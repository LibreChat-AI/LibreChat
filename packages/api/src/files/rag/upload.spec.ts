import os from 'node:os';
import path from 'node:path';
import FormData from 'form-data';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import type { AxiosInstance } from 'axios';
import { isDefinitiveFileStorageFailure } from '../operations';
import { createVectorFileUploader } from './upload';
import { RagEmbeddingError } from './errors';

let directory: string;
let file: { path: string; originalname: string; size: number; mimetype: string };
const fileId = 'file';
const receipt = {
  status: false,
  file_id: fileId,
  error: { code: 'RAG_EMBEDDING_REFUSED', side_effects: 'none' },
};

beforeAll(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), 'rag-upload-'));
  file = {
    path: path.join(directory, 'notes.txt'),
    originalname: 'notes.txt',
    size: 5,
    mimetype: 'text/plain',
  };
  await writeFile(file.path, 'notes');
});
afterAll(async () => rm(directory, { recursive: true, force: true }));

function setup(data: unknown, status = 200) {
  const post = jest.fn().mockResolvedValue({ status, data });
  const generateToken = jest.fn((_userId: string, _entityId?: string) => 'test-token');
  const upload = createVectorFileUploader({
    baseUrl: 'http://rag.test',
    httpClient: { post } as Pick<AxiosInstance, 'post'>,
    generateToken,
  });
  const onUploadStart = jest.fn();
  const params = { req: { user: { id: 'user' } }, file, file_id: fileId, onUploadStart };
  return { post, generateToken, upload, params, onUploadStart };
}

it('preserves successful embedding, multipart fields and cancellation', async () => {
  const { upload, params, post, generateToken, onUploadStart } = setup({
    status: true,
    known_type: true,
    file_id: fileId,
  });
  const signal = new AbortController().signal;
  await expect(
    upload({ ...params, entity_id: 'agent', storageMetadata: { source: 'local' }, signal }),
  ).resolves.toEqual({ bytes: 5, filename: 'notes.txt', filepath: 'vectordb', embedded: true });
  expect(generateToken.mock.calls).toEqual([['user', 'agent']]);
  expect(post).toHaveBeenCalledWith(
    'http://rag.test/embed',
    expect.any(FormData),
    expect.objectContaining({
      signal,
      headers: expect.objectContaining({ Authorization: 'Bearer test-token' }),
    }),
  );
  expect(onUploadStart.mock.calls).toEqual([[]]);
});

async function readMultipartBody(form: FormData): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    form.on('data', (chunk: Buffer | string) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    form.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    form.on('error', reject);
    form.resume();
  });
}

it('preserves original filename and resolved MIME type when forwarding to RAG', async () => {
  const stagedPath = path.join(directory, 'staged-1234-GeneralProfile_boot_modified.wprp');
  await writeFile(stagedPath, '<?xml version="1.0"?><WindowsPerformanceRecorder/>');

  let multipartBody = '';
  const post = jest.fn().mockImplementation(async (_url: string, body: FormData) => {
    multipartBody = await readMultipartBody(body);
    return { status: 200, data: { status: true, known_type: true, file_id: fileId } };
  });
  const upload = createVectorFileUploader({
    baseUrl: 'http://rag.test',
    httpClient: { post } as Pick<AxiosInstance, 'post'>,
    generateToken: () => 'test-token',
  });

  await expect(
    upload({
      req: { user: { id: 'user' } },
      file: {
        path: stagedPath,
        originalname: 'GeneralProfile_boot_modified.wprp',
        mimetype: 'application/xml',
        size: 50,
      },
      file_id: fileId,
    }),
  ).resolves.toEqual({
    bytes: 50,
    filename: 'GeneralProfile_boot_modified.wprp',
    filepath: 'vectordb',
    embedded: true,
  });

  expect(multipartBody).toContain(
    'Content-Disposition: form-data; name="file"; filename="GeneralProfile_boot_modified.wprp"',
  );
  expect(multipartBody).toContain('Content-Type: application/xml\r\n');
});

it('infers MIME type from extension on generic fallback and sanitizes multipart metadata', async () => {
  const stagedPath = path.join(directory, 'provision-abc.wprp');
  await writeFile(stagedPath, '<?xml version="1.0"?><WindowsPerformanceRecorder/>');

  const captured: string[] = [];
  const post = jest.fn().mockImplementation(async (_url: string, body: FormData) => {
    captured.push(await readMultipartBody(body));
    return { status: 200, data: { status: true, known_type: true, file_id: fileId } };
  });
  const upload = createVectorFileUploader({
    baseUrl: 'http://rag.test',
    httpClient: { post } as Pick<AxiosInstance, 'post'>,
    generateToken: () => 'test-token',
  });

  await upload({
    req: { user: { id: 'user' } },
    file: {
      path: stagedPath,
      originalname: 'C:\\Profiles\\GeneralProfile.wprp',
      mimetype: 'application/octet-stream',
      size: 50,
    },
    file_id: fileId,
  });

  expect(captured[0]).toContain(
    'Content-Disposition: form-data; name="file"; filename="GeneralProfile.wprp"',
  );
  expect(captured[0]).toContain('Content-Type: application/xml\r\n');

  await upload({
    req: { user: { id: 'user' } },
    file: {
      path: stagedPath,
      originalname: '../../profile.wprp',
      mimetype: 'APPLICATION/XML; charset=utf-8',
      size: 50,
    },
    file_id: fileId,
  });

  expect(captured[1]).toContain(
    'Content-Disposition: form-data; name="file"; filename="profile.wprp"',
  );
  expect(captured[1]).toContain('Content-Type: application/xml\r\n');

  await upload({
    req: { user: { id: 'user' } },
    file: {
      path: stagedPath,
      originalname: 'safe.wprp',
      mimetype: 'text/plain\r\nX-Injected: bad',
      size: 50,
    },
    file_id: fileId,
  });

  expect(captured[2]).not.toContain('X-Injected');
  expect(captured[2]).toContain('Content-Type: application/octet-stream\r\n');
});

it('recognizes only a request-matched no-side-effect refusal receipt', async () => {
  const { upload, params, onUploadStart } = setup(receipt);
  const error = await upload(params).catch((error: Error) => error);
  expect(error).toBeInstanceOf(RagEmbeddingError);
  expect(error).toMatchObject({ code: 'RAG_EMBEDDING_REFUSED', fileRefused: true });
  expect(isDefinitiveFileStorageFailure(error)).toBe(true);
  expect(onUploadStart.mock.calls).toEqual([[], ['rejected']]);
});

it.each([
  null,
  undefined,
  '',
  [],
  {},
  { status: true },
  { status: 1, known_type: true },
  { status: true, known_type: 'true' },
  { status: true, known_type: false },
  { status: false, known_type: true },
  { status: false, known_type: false },
  { status: false, message: 'RAG_EMBEDDING_REFUSED side_effects none' },
  { ...receipt, file_id: 'another-file' },
  { ...receipt, file_id: undefined },
  { ...receipt, status: true },
  { ...receipt, error: { code: 'RAG_EMBEDDING_REFUSED' } },
  { ...receipt, error: { code: 'RAG_EMBEDDING_REFUSED', side_effects: 'unknown' } },
  { ...receipt, error: { code: 'other', side_effects: 'none' } },
  { status: true, known_type: true, error: receipt.error },
  { status: true, known_type: true, file_id: 'another-file' },
])('retains uncertainty for a legacy, contradictory or malformed response: %j', async (data) => {
  const { upload, params, onUploadStart } = setup(data);
  const error = await upload(params).catch((error: Error) => error);
  expect(error).toMatchObject({ code: 'RAG_EMBEDDING_OUTCOME_UNKNOWN' });
  expect(isDefinitiveFileStorageFailure(error)).toBe(false);
  expect(onUploadStart.mock.calls).toEqual([[]]);
});

it.each([
  { code: 'ETIMEDOUT' },
  { code: 'ECONNRESET' },
  { code: 'ERR_CANCELED' },
  { response: { status: 408 } },
  { response: { status: 409 } },
  { response: { status: 500 } },
  { response: { status: 502 } },
  { response: { status: 503 } },
  { response: { status: '400' } },
  { status: 400 },
  { code: 'RAG_EMBEDDING_REFUSED' },
])('retains uncertainty for a request without a definite HTTP refusal: %j', async (details) => {
  const { upload, params, post, onUploadStart } = setup(undefined);
  const secret = 'private-document SQL bearer-test-token';
  post.mockRejectedValueOnce(Object.assign(new Error(secret), details));
  const error = await upload(params).catch((error: Error) => error);
  expect(error).toMatchObject({ code: 'RAG_EMBEDDING_OUTCOME_UNKNOWN' });
  expect(error).not.toHaveProperty('cause');
  expect(String(error)).not.toContain(secret);
  expect(isDefinitiveFileStorageFailure(error)).toBe(false);
  expect(onUploadStart.mock.calls).toEqual([[]]);
});

it.each([400, 401, 403, 404, 413, 415, 422, 429])(
  'treats HTTP %i as a refusal without exposing the upstream error',
  async (status) => {
    const { upload, params, post, onUploadStart } = setup(undefined);
    const secret = 'private-document SQL bearer-test-token';
    post.mockRejectedValueOnce(
      Object.assign(new Error(secret), { response: { status, data: { detail: secret } } }),
    );
    const error = await upload(params).catch((error: Error) => error);
    expect(error).toBeInstanceOf(RagEmbeddingError);
    expect(error).toMatchObject({ code: 'RAG_EMBEDDING_REFUSED' });
    expect(error).not.toHaveProperty('cause');
    expect(error).not.toHaveProperty('response');
    expect(String(error)).not.toContain(secret);
    expect(isDefinitiveFileStorageFailure(error)).toBe(true);
    expect(onUploadStart.mock.calls).toEqual([[], ['rejected']]);
  },
);

it.each([
  [400, true],
  [413, true],
  [415, true],
  [422, true],
  [401, false],
  [403, false],
  [404, false],
  [429, false],
  [500, false],
])('tells a refused file from a refused request: HTTP %i', async (status, fileRefused) => {
  const { upload, params, post } = setup(undefined);
  post.mockRejectedValueOnce(Object.assign(new Error('refused'), { response: { status } }));
  await expect(upload(params)).rejects.toMatchObject({ fileRefused });
});

it('does not trust a no-side-effect body outside a successful HTTP response', async () => {
  const { upload, params } = setup(receipt, 500);
  await expect(upload(params)).rejects.toMatchObject({ code: 'RAG_EMBEDDING_OUTCOME_UNKNOWN' });
});

it.each([400, 422])('treats a resolved HTTP %i as a refusal', async (status) => {
  const { upload, params } = setup(undefined, status);
  await expect(upload(params)).rejects.toMatchObject({ code: 'RAG_EMBEDDING_REFUSED' });
});

it.each([undefined, NaN, '200', 199, 300, 500])(
  'rejects a non-success or malformed HTTP status without releasing the claim: %j',
  async (status) => {
    const { upload, params, post } = setup(receipt);
    post.mockResolvedValueOnce({ status, data: receipt });
    await expect(upload(params)).rejects.toMatchObject({ code: 'RAG_EMBEDDING_OUTCOME_UNKNOWN' });
  },
);

it('sanitizes credential setup failures before dispatch', async () => {
  const { upload, params, generateToken, post, onUploadStart } = setup(receipt);
  generateToken.mockImplementationOnce(() => {
    throw new Error('private-signing-key');
  });
  const error = await upload(params).catch((error: Error) => error);
  expect(error).toMatchObject({ code: 'RAG_EMBEDDING_OUTCOME_UNKNOWN' });
  expect(String(error)).not.toContain('private-signing-key');
  expect(error).not.toHaveProperty('cause');
  expect(post).not.toHaveBeenCalled();
  expect(onUploadStart).not.toHaveBeenCalled();
});

it.each([
  Object.assign(new Error('refused'), { code: 'ECONNREFUSED', syscall: 'connect' }),
  Object.assign(new Error('unknown host'), { code: 'ENOTFOUND', syscall: 'getaddrinfo' }),
])('treats a request that never reached the RAG API as a refusal: $code', async (failure) => {
  const { upload, params, post, onUploadStart } = setup(undefined);
  post.mockRejectedValueOnce(failure);
  const error = await upload(params).catch((error: Error) => error);
  expect(error).toMatchObject({ code: 'RAG_EMBEDDING_REFUSED', fileRefused: false });
  expect(onUploadStart.mock.calls).toEqual([[], ['rejected']]);
});

it.each([
  [{ status: false, file_id: fileId, known_type: true, message: 'failed' }, true],
  [{ status: false, file_id: 'other' }, false],
  [{ status: false }, false],
  [{ status: true, known_type: false, file_id: fileId }, false],
])('records that the RAG API reported a failure for this file: %j', async (data, answered) => {
  const { upload, params } = setup(data);
  await expect(upload(params)).rejects.toMatchObject({
    code: 'RAG_EMBEDDING_OUTCOME_UNKNOWN',
    answered,
  });
});

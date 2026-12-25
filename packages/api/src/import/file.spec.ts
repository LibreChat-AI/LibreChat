import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createLegacyImportUploadMiddleware, readJsonExport } from './file';
import { isConversationImportError } from '~/conversations/import';

let dir: string;
let path: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'conversation-file-'));
  path = join(dir, 'upload.json');
});
afterEach(() => rm(dir, { recursive: true, force: true }));

it('reads a file that is exactly at every limit', async () => {
  const text = '[{"title":"a, [b] {c} \\" d"},[]]';
  await writeFile(path, text);
  await expect(
    readJsonExport(path, { maxEntryBytes: text.length, maxDepth: 2, maxNodes: 4 }),
  ).resolves.toEqual([{ title: 'a, [b] {c} " d' }, []]);
});

it.each([
  ['maxEntryBytes', { maxEntryBytes: 5 }, '[1,2,3]', 413],
  ['maxTotalBytes', { maxTotalBytes: 5 }, '[1,2,3]', 413],
  ['maxNodes', { maxNodes: 2 }, '[1,2,3]', 400],
  ['maxDepth', { maxDepth: 2 }, '[[[]]]', 400],
  ['the JSON format', undefined, '{"title":', 400],
])('answers a file outside %s with a status', async (_name, limits, text, statusCode) => {
  await writeFile(path, text);
  const error = await readJsonExport(path, limits).catch((reason) => reason);
  expect(isConversationImportError(error)).toBe(true);
  expect(error).toMatchObject({
    statusCode,
    body: { error: 'invalid_request', message: expect.any(String) },
  });
});

it('applies the default limits without configuration', async () => {
  await writeFile(path, '['.repeat(129) + ']'.repeat(129));
  await expect(readJsonExport(path)).rejects.toMatchObject({ statusCode: 400 });
});

it('keeps a storage failure distinct from a refused file', async () => {
  await expect(readJsonExport(join(dir, 'missing.json'))).rejects.toMatchObject({
    code: 'ENOENT',
  });
});

describe('createLegacyImportUploadMiddleware', () => {
  function runMiddleware(
    uploadImpl: (req: unknown, res: unknown, cb: (err?: unknown) => void) => void,
  ) {
    const status = jest.fn();
    const json = jest.fn();
    const res = { status: status.mockImplementation(() => ({ json })) };
    const next = jest.fn();
    const req = {};
    createLegacyImportUploadMiddleware(uploadImpl as never)(req as never, res as never, next);
    return { status, json, next };
  }

  it('maps LIMIT_FILE_SIZE to 413, MulterError and missing file to 400, and forwards other errors', () => {
    const tooLarge = runMiddleware((_req, _res, cb) => cb({ code: 'LIMIT_FILE_SIZE' }));
    expect(tooLarge.status).toHaveBeenCalledWith(413);
    expect(tooLarge.next).not.toHaveBeenCalled();

    const badField = runMiddleware((_req, _res, cb) =>
      cb({ name: 'MulterError', code: 'LIMIT_UNEXPECTED_FILE' }),
    );
    expect(badField.status).toHaveBeenCalledWith(400);
    expect(badField.next).not.toHaveBeenCalled();

    for (const message of [
      'Multipart: Boundary not found',
      'Unexpected end of form',
      'Unsupported content type: multipart/mixed',
    ]) {
      const brokenMultipart = runMiddleware((_req, _res, cb) => cb(new Error(message)));
      expect(brokenMultipart.status).toHaveBeenCalledWith(400);
      expect(brokenMultipart.next).not.toHaveBeenCalled();
    }

    const missingFile = runMiddleware((_req, _res, cb) => cb());
    expect(missingFile.status).toHaveBeenCalledWith(400);
    expect(missingFile.next).not.toHaveBeenCalled();

    const storageErr = new Error('disk full');
    const forwarded = runMiddleware((_req, _res, cb) => cb(storageErr));
    expect(forwarded.status).not.toHaveBeenCalled();
    expect(forwarded.next).toHaveBeenCalledWith(storageErr);

    const ok = runMiddleware((req, _res, cb) => {
      (req as { file?: object }).file = { path: '/tmp/a.json' };
      cb();
    });
    expect(ok.status).not.toHaveBeenCalled();
    expect(ok.next).toHaveBeenCalledWith();
  });
});

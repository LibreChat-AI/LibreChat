import { once } from 'node:events';
import { Readable } from 'node:stream';
import fetch, { Response } from 'node-fetch';
import { Providers } from '@librechat/agents';
import { createServer, connect } from 'node:net';
import type { AddressInfo } from 'node:net';
import type { ServerRequest } from '~/types';
import {
  hasNonPersistableDocumentUrl,
  parseRemoteDocumentUrl,
  readRemoteDocument,
} from './documentUrl';
import { validateResponseRequest } from '../responses/service';
import { DocumentServiceError } from '~/files/upload/errors';
import { createValidPdf } from '~/files/encode/pdf.fixture';
import { resolveRemoteInputFiles } from './documents';
import * as parser from '~/files/pdf-process';

jest.mock('node-fetch', () => {
  const actual = jest.requireActual('node-fetch');
  return { ...actual, __esModule: true, default: jest.fn(actual) };
});

const origin = 'https://documents.example';
const url = origin + '/manual.txt?signature=keep-private';
const req = {
  config: { fileConfig: { remoteDocumentOrigins: [origin] } },
} as unknown as ServerRequest;
const agent = { provider: Providers.ANTHROPIC };
const host = {
  req,
  principal: { userId: 'owner' },
  primaryConfig: agent,
  recipients: [agent],
  getOwnedFiles: jest.fn(),
  getStrategyFunctions: jest.fn(),
};
const transport = jest.mocked(fetch);
const input = (value: string) => [
  { role: 'user', content: [{ type: 'input_file', file_url: value }] },
];
const textResponse = (body: string | Buffer, headers: Record<string, string> = {}) =>
  new Response(body, { headers: { 'content-type': 'text/plain', ...headers } });

beforeEach(() => {
  transport.mockReset();
});

it('delivers an allowlisted document as bytes without forwarding a signed URL or credentials to the provider', async () => {
  transport.mockResolvedValueOnce(textResponse('works'));
  const part = { type: 'input_file', file_url: url };
  const files = await resolveRemoteInputFiles(
    'responses',
    [{ role: 'user', content: [part] }],
    host,
  );
  const block = files?.get(part);
  expect(block).toEqual(
    expect.objectContaining({
      type: 'document',
      source: { type: 'text', media_type: 'text/plain', data: 'works' },
    }),
  );
  expect(JSON.stringify(block)).not.toContain('keep-private');
  expect(transport).toHaveBeenCalledWith(
    new URL(url),
    expect.objectContaining({
      redirect: 'error',
      compress: false,
      size: expect.any(Number),
      signal: expect.anything(),
      agent: expect.anything(),
      headers: { 'Accept-Encoding': 'identity' },
    }),
  );
  expect(host.getOwnedFiles).not.toHaveBeenCalled();
});

it.each([
  'http://documents.example/report',
  'https://documents.example.evil.test/file',
  'https://user:pass@documents.example/file',
  'https://documents.example/file#fragment',
  'file:///tmp/report',
  'https://documents.example:444/file',
])('rejects a nonmatching or invalid URL before contacting the transport', async (value) => {
  await expect(resolveRemoteInputFiles('responses', input(value), host)).rejects.toMatchObject({
    status: 400,
  });
  expect(transport).not.toHaveBeenCalled();
});

it('requires an explicitly configured origin and rejects Chat file_url even with a matching origin', async () => {
  expect(() => parseRemoteDocumentUrl(url)).toThrow('not enabled');
  await expect(
    resolveRemoteInputFiles(
      'chat',
      [{ role: 'user', content: [{ type: 'file', file: { file_url: url } }] }],
      host,
    ),
  ).rejects.toMatchObject({ status: 400 });
  expect(transport).not.toHaveBeenCalled();
});

it.each([
  () => textResponse('body', { 'content-length': '1048576' }),
  () => textResponse('body', { 'content-encoding': 'gzip' }),
  () => textResponse('body', { 'content-type': 'application/javascript' }),
  () => textResponse(Buffer.from([0, 255])),
  () => textResponse('not a PDF', { 'content-type': 'application/pdf' }),
  () =>
    new Response(undefined, { status: 302, headers: { location: 'https://127.0.0.1/private' } }),
])('rejects a bad size, type, encoding, or redirect with a redacted response', async (response) => {
  transport.mockResolvedValueOnce(response());
  const error = await readRemoteDocument(new URL(url), req, 32, () => true).catch((e) => e);
  expect(error.status).toBeGreaterThanOrEqual(400);
  expect(error.message).not.toContain('keep-private');
  expect(transport).toHaveBeenCalledTimes(1);
});

it('says that a PDF could not be checked in time instead of calling it invalid', async () => {
  const pdf = createValidPdf(5);
  const spy = jest
    .spyOn(parser, 'parsePdfInProcess')
    .mockRejectedValueOnce(new DocumentServiceError('BUSY'));
  const read = () => {
    transport.mockResolvedValueOnce(
      textResponse(Buffer.from(pdf), { 'content-type': 'application/pdf' }),
    );
    return readRemoteDocument(new URL(url), req, pdf.length, () => true);
  };
  await expect(read()).rejects.toMatchObject({ status: 503, code: 'file_check_unavailable' });
  await expect(read()).resolves.toMatchObject({ type: 'application/pdf', bytes: pdf.length });
  spy.mockRestore();
});

it('rejects streamed byte overruns, including responses without Content-Length', async () => {
  const response = new Response(Readable.from(['payload exceeds max']), {
    headers: { 'content-type': 'text/plain' },
    size: 3,
  });
  transport.mockResolvedValueOnce(response);
  await expect(readRemoteDocument(new URL(url), req, 3, () => true)).rejects.toMatchObject({
    status: 413,
  });
});

it('stops a cancelled request before any HTTP work', async () => {
  await expect(
    readRemoteDocument(new URL(url), req, 32, () => true, AbortSignal.abort()),
  ).rejects.toThrow('cancelled');
  expect(transport).not.toHaveBeenCalled();
});

it('blocks an already-aborted transfer deadline', async () => {
  transport.mockImplementationOnce(
    async (_url, options) =>
      new Promise((_resolve, reject) => {
        options?.signal?.addEventListener('abort', () => reject(new Error('private request URL')));
      }),
  );
  const limited = { config: { timeouts: { fileFetchMs: 10 } } } as unknown as ServerRequest;
  await expect(readRemoteDocument(new URL(url), limited, 100, () => true)).rejects.toMatchObject({
    status: 408,
  });
});

it.each([
  ['127.0.0.1', '127.0.0.1'],
  ['::1', '[::1]'],
  ['127.0.0.1', '[::ffff:127.0.0.1]'],
])(
  'prevents any TCP connection to a listening private literal %s (%s)',
  async (listenHost, literal) => {
    const server = createServer();
    let connections = 0;
    server.on('connection', (socket) => {
      connections++;
      socket.destroy();
    });
    try {
      server.listen(0, listenHost);
      await once(server, 'listening');
      const { port } = server.address() as AddressInfo;
      const control = connect(port, literal.replace(/^\[|\]$/g, ''));
      await once(control, 'close');
      expect(connections).toBe(1);
      const approvedOrigin = new URL('https://' + literal + ':' + port).origin;
      const deps = {
        ...host,
        req: {
          config: { fileConfig: { remoteDocumentOrigins: [approvedOrigin] } },
        } as unknown as ServerRequest,
      };
      transport.mockImplementation(jest.requireActual<typeof fetch>('node-fetch'));
      await expect(
        resolveRemoteInputFiles('responses', input(approvedOrigin + '/file'), deps),
      ).rejects.toMatchObject({ status: 400, message: 'Document download failed.' });
      expect(connections).toBe(1);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  },
);

it('allows query-bearing URLs only on explicitly unstored foreground requests, or in a function result', () => {
  expect(
    hasNonPersistableDocumentUrl([
      { type: 'function_call_output', output: [{ type: 'input_file', file_url: url }] },
    ]),
  ).toBe(false);
  const request = { model: 'agent', input: input(url) };
  expect(validateResponseRequest({ ...request, background: true, store: true })).toMatchObject({
    valid: false,
  });
  expect(validateResponseRequest(request)).toMatchObject({ valid: false });
  expect(validateResponseRequest({ ...request, store: false })).toMatchObject({ valid: true });
  expect(
    validateResponseRequest({ ...request, input: input(origin + '/public.pdf'), background: true }),
  ).toMatchObject({ valid: true });
});

it('fetches a repeated URL once and counts every occurrence against the remaining budget', async () => {
  const configured = {
    ...host,
    req: {
      config: {
        fileConfig: {
          remoteDocumentOrigins: [origin],
          endpoints: { anthropic: { totalSizeLimit: 6 / (1024 * 1024) } },
        },
      },
    } as unknown as ServerRequest,
  };
  transport.mockResolvedValueOnce(textResponse('works'));
  const part = { type: 'input_file', file_url: origin + '/public.txt' };
  await expect(
    resolveRemoteInputFiles(
      'responses',
      [{ role: 'user', content: [part, { ...part }] }],
      configured,
    ),
  ).rejects.toMatchObject({ status: 413 });
  expect(transport).toHaveBeenCalledTimes(1);
});

it('applies opaque file content policy before opening a remote connection', async () => {
  const protectedHost = {
    ...host,
    req: {
      config: {
        ...req.config,
        filters: { files: { pii: { uninspectable: 'block' } } },
      },
    } as unknown as ServerRequest,
  };
  await expect(
    resolveRemoteInputFiles('responses', input(origin + '/masked.txt'), protectedHost),
  ).rejects.toThrow();
  expect(transport).not.toHaveBeenCalled();
});

it.each([{ fileSizeLimit: 0 }, { totalSizeLimit: 0 }, { fileSizeLimit: 0, totalSizeLimit: 0 }])(
  'retains the protocol cap for unlimited endpoint settings %j',
  async (limits) => {
    transport.mockResolvedValue(textResponse('document'));
    const configured = {
      ...host,
      req: {
        config: { fileConfig: { remoteDocumentOrigins: [origin], endpoints: { default: limits } } },
      } as unknown as ServerRequest,
    };
    const result = await resolveRemoteInputFiles(
      'responses',
      input(origin + '/readme.txt'),
      configured,
    );
    expect(result?.size).toBe(1);
    expect(transport.mock.lastCall?.[1]?.size).toBeGreaterThan(0);
  },
);

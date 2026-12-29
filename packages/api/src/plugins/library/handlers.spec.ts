import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { promises as fs, existsSync } from 'node:fs';
import { AppService } from '@librechat/data-schemas';
import type { PluginError } from 'librechat-data-provider';
import type { RequestHandler } from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import type { PluginHandlerDeps, PluginHandlers } from './handlers';
import type { PluginService } from './service';
import { createPluginHandlers } from './handlers';

const checksum = 'c'.repeat(64);
const error = jest.fn();
const service: jest.Mocked<PluginService> = {
  list: jest.fn(),
  preview: jest.fn(),
  add: jest.fn(),
  get: jest.fn(),
  getSkill: jest.fn(),
  previewUpdate: jest.fn(),
  update: jest.fn(),
  saveInstall: jest.fn(),
  removeInstall: jest.fn(),
  remove: jest.fn(),
};

let server: Server;
let base: string;

beforeAll(async () => {
  const receiveFile: PluginHandlerDeps['receiveFile'] =
    ({ fileSize }) =>
    (req, _res, next) => {
      const { size, code } = req.query;
      const failure = Number(size) > fileSize ? 'LIMIT_FILE_SIZE' : code;
      next(failure ? { code: String(failure) } : undefined);
    };
  const handlers = createPluginHandlers({ service, receiveFile, logger: { error } });
  const app = express();
  app.use(express.json());
  const config = await AppService({ config: {} });
  /** What the middleware in front of the handlers adds to a request. */
  const on =
    (run: PluginHandlers['list']): RequestHandler =>
    (req, res) =>
      void run(
        Object.assign(req, { user: { id: 'user-1', role: 'USER', tenantId: 't1' }, config }),
        res,
      );
  app.get('/', on(handlers.list));
  app.post('/', on(handlers.add));
  app.post('/preview', on(handlers.preview));
  app.put('/:id/install', on(handlers.saveInstall));
  app.delete('/:id', on(handlers.remove));
  app.post('/:id/versions', on(handlers.update));
  app.post('/upload', (req, res) => {
    const file = req.query.path ? { path: String(req.query.path) } : undefined;
    handlers.readUpload(Object.assign(req, { user: undefined, config, file }), res, () => {
      res.json({ isThere: file && existsSync(file.path) });
    });
  });
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise((resolve) => server.close(resolve)));
afterEach(() => jest.clearAllMocks());

async function waitFor(isDone: () => boolean): Promise<void> {
  for (let tries = 0; !isDone(); tries++) {
    if (tries === 100) {
      throw new Error('It did not happen');
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function send(method: string, route: string, body?: unknown) {
  const response = await fetch(`${base}${route}`, {
    method,
    ...(body !== undefined && {
      body: JSON.stringify(body),
      headers: { 'content-type': 'application/json' },
    }),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

it('passes on who is asking', async () => {
  service.list.mockResolvedValueOnce({ ok: true, value: { plugins: [] } });
  service.remove.mockResolvedValueOnce({ ok: true, value: null });
  expect(await send('GET', '/')).toEqual({ status: 200, body: { plugins: [] } });
  expect(service.list).toHaveBeenCalledWith({
    config: expect.any(Object),
    user: { id: 'user-1', role: 'USER', tenantId: 't1', idOnTheSource: null },
  });
  expect(await send('DELETE', '/p1')).toEqual({ status: 204, body: null });
});

it.each([
  ['POST', '/preview', {}],
  ['POST', '/preview', { address: 'acme/kits', commit: 'main' }],
  ['POST', '/', { address: 'acme/kits' }],
  ['POST', '/', { checksum }],
  ['POST', '/p1/versions', {}],
  ['PUT', '/p1/install', { enabled: 'yes' }],
  ['PUT', '/p1/install', { enabled: true, accept: 0 }],
])('refuses %s %s with %j', async (method, route, body) => {
  expect(await send(method, route, body)).toEqual({
    status: 400,
    body: { error: { code: 'invalid_request' } },
  });
});

it('answers with the status of each failure', async () => {
  const order = { address: 'acme/kits', checksum };
  service.add.mockResolvedValueOnce({ ok: false, error: { code: 'plugin_limit' } });
  expect((await send('POST', '/', order)).status).toBe(403);
  const limited: PluginError = { code: 'github_rate_limited', retryAt: 5 };
  service.preview.mockResolvedValueOnce({ ok: false, error: limited });
  expect(await send('POST', '/preview', order)).toEqual({ status: 429, body: { error: limited } });
});

it('takes an upload within the limits', async () => {
  const limit = 50 * 1024 * 1024;
  expect((await send('POST', `/upload?size=${limit}`, {})).status).toBe(200);
  expect(await send('POST', `/upload?size=${limit + 1}`, {})).toEqual({
    status: 413,
    body: { error: { code: 'plugin_too_large' } },
  });
  expect(await send('POST', '/upload?code=broken', {})).toEqual({
    status: 400,
    body: { error: { code: 'invalid_request' } },
  });
});

it('deletes an upload once it is answered', async () => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'plugin-upload-'));
  const file = path.join(folder, 'kit.zip');
  await fs.writeFile(file, 'zip');
  const answer = await send('POST', `/upload?path=${encodeURIComponent(file)}`, {});
  expect(answer.body).toEqual({ isThere: true });
  await waitFor(() => !existsSync(file));
  await fs.rm(folder, { recursive: true });
});

it('says nothing about an unexpected error', async () => {
  service.add.mockRejectedValueOnce(new Error('mongodb://secret'));
  const answer = await send('POST', '/', { address: 'acme/kits', checksum });
  expect(answer).toEqual({ status: 500, body: { error: { code: 'server_error' } } });
  expect(JSON.stringify(error.mock.calls)).not.toContain('secret');
});

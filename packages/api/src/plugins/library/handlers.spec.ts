import express from 'express';
import { AppService } from '@librechat/data-schemas';
import type { PluginError } from 'librechat-data-provider';
import type { RequestHandler } from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import type { PluginHandlers } from './handlers';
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
  const handlers = createPluginHandlers({ service, logger: { error } });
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
  app.post('/upload', (_req, res) => handlers.refuseUpload({ code: 'LIMIT_FILE_SIZE' }, res));
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise((resolve) => server.close(resolve)));
afterEach(() => jest.clearAllMocks());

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
  expect((await send('POST', '/upload', {})).status).toBe(413);
});

it('says nothing about an unexpected error', async () => {
  service.add.mockRejectedValueOnce(new Error('mongodb://secret'));
  const answer = await send('POST', '/', { address: 'acme/kits', checksum });
  expect(answer).toEqual({ status: 500, body: { error: { code: 'server_error' } } });
  expect(JSON.stringify(error.mock.calls)).not.toContain('secret');
});

import { connect } from 'node:net';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebhookHTTPServer, scrapeAllowed } from './http';

const log = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };

it('keeps the dispatch slot free while another request is still sending its body', async () => {
  const dispatch = jest.fn(async () => ({ status: 200, body: { ok: true } }));
  const webhook = new WebhookHTTPServer({
    log,
    ready: () => true,
    match: () => true,
    capacity: 1,
    ingress: {
      maxBodyBytes: 1024,
      deadlineMs: 2000,
      signatureHeader: 'x-signature',
      timestampHeader: 'x-timestamp',
      failureEvent: 'failed',
    },
    dispatch,
  });
  const server = createServer((req, res) => void webhook.http(req, res));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const slow = connect(port, '127.0.0.1');
  try {
    await new Promise<void>((resolve) => slow.once('connect', resolve));
    slow.write('POST /hook HTTP/1.1\r\nHost: x\r\nContent-Length: 100\r\n\r\n{');
    await new Promise((resolve) => setTimeout(resolve, 50));
    const answered = await fetch('http://127.0.0.1:' + port + '/hook', {
      method: 'POST',
      body: '{}',
    });
    expect(answered.status).toBe(200);
    expect(dispatch).toHaveBeenCalledTimes(1);
  } finally {
    slow.destroy();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it.each([
  ['the default budgets', undefined, ['127.0.0.2', '127.0.0.2', '127.0.0.3', '127.0.0.3']],
  ['configured budgets', { source: 1, total: 2 }, ['127.0.0.2', '127.0.0.3']],
])('bounds slow readers across every source with %s', async (_name, readers, sources) => {
  const webhook = new WebhookHTTPServer({
    log,
    ready: () => true,
    match: () => true,
    capacity: 1,
    readers,
    ingress: {
      maxBodyBytes: 1024,
      deadlineMs: 2000,
      signatureHeader: 'x-signature',
      timestampHeader: 'x-timestamp',
      failureEvent: 'failed',
    },
    dispatch: async () => ({ status: 200, body: { ok: true } }),
  });
  const server = createServer((req, res) => void webhook.http(req, res));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const slow = (localAddress: string) =>
    new Promise<ReturnType<typeof connect>>((resolve) => {
      const socket = connect({ port, host: '127.0.0.1', localAddress }, () => {
        socket.write('POST /hook HTTP/1.1\r\nHost: x\r\nContent-Length: 100\r\n\r\n{');
        resolve(socket);
      });
    });
  const sockets = await Promise.all(sources.map(slow));
  try {
    await new Promise((resolve) => setTimeout(resolve, 50));
    const extra = await slow('127.0.0.4');
    sockets.push(extra);
    const answer = await new Promise<string>((resolve) =>
      extra.once('data', (data) => resolve(String(data))),
    );
    expect(answer).toMatch(/^HTTP\/1\.1 503/);
  } finally {
    for (const socket of sockets) socket.destroy();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it('serves metrics only to a scraper presenting the configured secret', () => {
  expect(scrapeAllowed('Bearer s3cret', 's3cret')).toBe(true);
  expect(scrapeAllowed(undefined, 's3cret')).toBe(false);
  expect(scrapeAllowed('Bearer wrong!', 's3cret')).toBe(false);
  expect(scrapeAllowed('Bearer s3cret', undefined)).toBe(false);
});

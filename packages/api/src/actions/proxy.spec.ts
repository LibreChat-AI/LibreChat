import axios from 'axios';
import http from 'node:http';
import { once } from 'node:events';
import { connect } from 'node:net';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { getActionTransport } from './transport';

/** Real proxy, real target and the machine's own resolver: only the network is local. */
describe('Actions through an outbound proxy', () => {
  const saved = { http_proxy: process.env.http_proxy, no_proxy: process.env.no_proxy };
  const sockets = new Set<Duplex>();
  const target = http.createServer((request, response) => response.end(`got ${request.url}`));
  const proxy = http.createServer();
  let tunnels: string[] = [];
  let plain = 0;
  let port = 0;

  beforeAll(async () => {
    proxy.on('request', (_request, response) => {
      plain++;
      response.end();
    });
    proxy.on('connect', (request, client: Duplex) => {
      tunnels.push(request.url ?? '');
      const upstream = connect(port, '127.0.0.1', () => {
        client.write('HTTP/1.1 200 Connection established\r\n\r\n');
        upstream.pipe(client).pipe(upstream);
      });
      for (const socket of [client, upstream]) {
        sockets.add(socket);
        socket.on('error', () => undefined);
      }
    });
    target.listen(0, '127.0.0.1');
    proxy.listen(0, '127.0.0.1');
    await Promise.all([once(target, 'listening'), once(proxy, 'listening')]);
    port = (target.address() as AddressInfo).port;
    process.env.http_proxy = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
    process.env.no_proxy = '';
  });

  beforeEach(() => {
    tunnels = [];
    plain = 0;
  });

  afterAll(async () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value == null) delete process.env[key];
      else process.env[key] = value;
    }
    sockets.forEach((socket) => socket.destroy());
    await Promise.all([target, proxy].map((server) => new Promise((done) => server.close(done))));
  });

  const send = (host: string, allowed?: string[]) => {
    const origin = `http://${host}:${port}`;
    return axios.get(`${origin}/items`, {
      ...getActionTransport(origin, allowed),
      timeout: 10_000,
    });
  };

  it.each(['localhost', '127.0.0.1'])(
    'refuses %s, a private address here, before the proxy is asked',
    async (host) => {
      await expect(send(host)).rejects.toMatchObject({ code: 'ESSRF' });
      expect(tunnels).toEqual([]);
    },
  );

  it.each([
    ['localhost', 'localhost'],
    ['localhost', '127.0.0.1'],
    ['127.0.0.1', '127.0.0.1'],
  ])('reaches %s when %s is allowed, by the address resolved here', async (host, allowed) => {
    const { data } = await send(host, [`${allowed}:${port}`, `[::1]:${port}`]);

    expect(data).toBe('got /items');
    expect(tunnels[tunnels.length - 1]).toMatch(
      new RegExp(`^(127\\.0\\.0\\.1|\\[::1\\]):${port}$`),
    );
    expect(plain).toBe(0);
  });
});

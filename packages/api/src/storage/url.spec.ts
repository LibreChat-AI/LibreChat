import { once } from 'node:events';
import { createServer } from 'node:http';
import type { Duplex } from 'node:stream';
import { createRemoteFileDownloader } from './url';
import { getProxyUrlForUrl } from '~/utils/proxy';

const { fetchRemoteFile } = createRemoteFileDownloader({ resolveProxy: getProxyUrlForUrl });

const originalEnv = process.env;

beforeEach(() => {
  process.env = { ...originalEnv };
  for (const name of [
    'PROXY',
    'proxy',
    'HTTP_PROXY',
    'http_proxy',
    'HTTPS_PROXY',
    'https_proxy',
    'NO_PROXY',
    'no_proxy',
  ]) {
    delete process.env[name];
  }
});

afterEach(() => {
  process.env = originalEnv;
});

it.each(['127.0.0.1', '[::1]'])('refuses a remote download to literal %s', async (host) => {
  await expect(fetchRemoteFile(`http://${host}:8080/file`)).rejects.toMatchObject({
    cause: expect.objectContaining({ message: 'Remote file URL targets a blocked address' }),
  });
});

it('keeps proxy routing and rechecks the destination after a redirect', async () => {
  const connections: string[] = [];
  const sockets = new Set<Duplex>();
  const proxy = createServer();
  proxy.on('connect', (request, socket) => {
    connections.push(request.url ?? '');
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    socket.once('data', (requestBytes) => {
      const redirect = requestBytes.toString().startsWith('GET /redirect ');
      socket.end(
        redirect
          ? 'HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1/blocked\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'
          : 'HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nOK',
      );
    });
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  const address = proxy.address();
  if (address == null || typeof address === 'string') throw new Error('Missing test proxy');
  process.env.HTTP_PROXY = `http://127.0.0.1:${address.port}`;
  process.env.NO_PROXY = '127.0.0.1';
  try {
    const response = await fetchRemoteFile('http://8.8.8.8/file');
    await expect(response.text()).resolves.toBe('OK');
    await expect(fetchRemoteFile('http://8.8.8.8/redirect')).rejects.toMatchObject({
      cause: expect.objectContaining({ message: 'Remote file URL targets a blocked address' }),
    });
    expect(connections).toEqual(['8.8.8.8:80', '8.8.8.8:80']);
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => proxy.close(() => resolve()));
  }
});

it('uses the guarded transport even if global fetch is wrapped', async () => {
  const globalFetch = jest.spyOn(global, 'fetch').mockRejectedValue(new Error('unexpected fetch'));
  try {
    await expect(
      fetchRemoteFile('http://127.0.0.1/file?host=googleapis.com'),
    ).rejects.toMatchObject({
      cause: expect.objectContaining({ message: 'Remote file URL targets a blocked address' }),
    });
    expect(globalFetch).not.toHaveBeenCalled();
  } finally {
    globalFetch.mockRestore();
  }
});

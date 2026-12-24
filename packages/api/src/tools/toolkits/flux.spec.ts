import { once } from 'node:events';
import { createServer } from 'node:http';
import type { IncomingMessage, RequestListener, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFluxImage, resolveFluxResultRequest } from './flux';
import { createRemoteFileDownloader } from '~/storage/url';

describe('resolveFluxResultRequest', () => {
  const taskId = 'task-123';

  it('uses the polling_url a global endpoint routes to another cluster', () => {
    const pollingUrl = 'https://api.us7.bfl.ai/v1/get_result?id=task-123';
    expect(resolveFluxResultRequest('https://api.bfl.ai', taskId, pollingUrl)).toEqual({
      url: pollingUrl,
    });
  });

  it('uses a polling_url on another cluster of the same domain as a regional base', () => {
    const pollingUrl = 'https://api.eu2.bfl.ai/v1/get_result?id=task-123';
    expect(resolveFluxResultRequest('https://api.eu.bfl.ai', taskId, pollingUrl)).toEqual({
      url: pollingUrl,
    });
  });

  it.each([
    ['missing', undefined],
    ['empty', ''],
    ['not a string', 42],
    ['malformed', 'not a url'],
    ['on another domain', 'https://evil.example.com/v1/get_result?id=task-123'],
    ['a lookalike domain', 'https://api.notbfl.ai/v1/get_result?id=task-123'],
    ['downgraded to http', 'http://api.eu2.bfl.ai/v1/get_result?id=task-123'],
  ])('falls back to get_result on the base URL when polling_url is %s', (_label, pollingUrl) => {
    expect(resolveFluxResultRequest('https://api.bfl.ai/', taskId, pollingUrl)).toEqual({
      url: 'https://api.bfl.ai/v1/get_result',
      params: { id: taskId },
    });
  });

  it.each([
    [
      'a public suffix shared with the base',
      'https://flux.example.co.uk',
      'https://attacker.co.uk/poll',
    ],
    [
      'a sibling on a multi-tenant suffix',
      'https://flux.workers.dev',
      'https://evil.workers.dev/poll',
    ],
    ['another port on the same host', 'http://localhost:8080', 'http://localhost:9090/poll'],
    [
      'a BFL cluster when the base is a proxy',
      'https://proxy.example.com',
      'https://api.eu2.bfl.ai/poll',
    ],
  ])('falls back for %s', (_label, baseUrl, pollingUrl) => {
    expect(resolveFluxResultRequest(baseUrl, taskId, pollingUrl)).toEqual({
      url: `${baseUrl}/v1/get_result`,
      params: { id: taskId },
    });
  });

  it('follows a polling_url on the same origin as a custom base URL', () => {
    expect(
      resolveFluxResultRequest('http://localhost:8080', taskId, 'http://localhost:8080/poll?id=1'),
    ).toEqual({ url: 'http://localhost:8080/poll?id=1' });
  });
});

describe('readFluxImage', () => {
  const { readRemoteFileBuffer } = createRemoteFileDownloader();
  const servers: Server[] = [];
  const image = jest.fn((_req: IncomingMessage, res: ServerResponse) => {
    res.end('image');
  });

  async function listen(handler: RequestListener): Promise<string> {
    const server = createServer(handler).listen(0, '127.0.0.1');
    servers.push(server);
    await once(server, 'listening');
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  beforeEach(() => image.mockClear());

  afterEach(async () => {
    for (const server of servers.splice(0)) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('reads an image from the configured host on a private network', async () => {
    const base = await listen(image);
    const read = await readFluxImage(readRemoteFileBuffer, `${base}/samples/1.png`, `${base}/`);
    expect(read.toString()).toBe('image');
  });

  it('checks the address of every other host, also after a redirect', async () => {
    const other = await listen(image);
    const base = await listen((_req, res) => {
      res.writeHead(302, { location: `${other}/1.png` }).end();
    });
    await expect(readFluxImage(readRemoteFileBuffer, `${other}/1.png`, base)).rejects.toThrow();
    await expect(readFluxImage(readRemoteFileBuffer, `${base}/1.png`, base)).rejects.toThrow();
    expect(image).not.toHaveBeenCalled();
  });
});

import http from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import type { PullRequestFetch } from '../../shared';

/** A local server that redirects every request to `/next`, and a real client that asks it. */
export async function startRedirect(): Promise<{
  fetchFn: PullRequestFetch;
  /** The paths that were asked for, in order. */
  paths: string[];
  close: () => Promise<void>;
}> {
  const paths: string[] = [];
  const server = http.createServer((request, response) => {
    paths.push(request.url ?? '');
    if (request.url !== '/next') response.writeHead(307, { location: '/next' });
    response.end('{}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  return {
    paths,
    fetchFn: (url, init) => fetch(`http://127.0.0.1:${port}${new URL(url).pathname}`, init),
    close: async () => {
      server.closeAllConnections();
      server.close();
      await once(server, 'close');
    },
  };
}

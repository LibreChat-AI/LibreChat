import http from 'node:http';
import type { Json } from './json.mts';
import { at, readJson } from './json.mts';

/** The file search service. It finds the same text in a file as the whole file holds. */
export class Search {
  /** What was searched for in which file, oldest first. Without a query, all of it was read. */
  readonly asked: Json[] = [];
  /** It answers that it is out of order. */
  down = false;
  private server = http.createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (this.down) {
      res.writeHead(503).end('{}');
      return;
    }
    const whole = /^\/documents\/([^/]+)\/context$/.exec(req.url ?? '');
    if (whole) {
      this.asked.push({ file: whole[1] });
      res.end(JSON.stringify(`Text of ${whole[1]}`));
      return;
    }
    const body = await readJson(req);
    const file = at(body, 'file_id');
    this.asked.push({ file, query: at(body, 'query') });
    const found = { page_content: `Text of ${String(file)}`, metadata: { source: 'paint.txt' } };
    res.end(JSON.stringify([[found, 0.1]]));
  });

  /** Returns the address the app reaches it at. */
  async start(): Promise<string> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    const address = this.server.address();
    if (address == null || typeof address === 'string') throw new Error('No address');
    return `http://127.0.0.1:${address.port}`;
  }

  async stop(): Promise<void> {
    if (!this.server.listening) return;
    this.server.closeAllConnections();
    await new Promise((resolve) => this.server.close(resolve));
  }
}

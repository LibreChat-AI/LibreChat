import http from 'node:http';
import type { Json } from './json.mts';
import { at, readJson } from './json.mts';

/** The file search service, for chats that get the text found in their files in the prompt. */
export class Search {
  /** What was searched for in which file, oldest first. */
  readonly asked: Json[] = [];
  private server = http.createServer(async (req, res) => {
    const body = await readJson(req);
    const file = at(body, 'file_id');
    this.asked.push({ file, query: at(body, 'query') });
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify([[{ page_content: `Text of ${String(file)}` }, 0.1]]));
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

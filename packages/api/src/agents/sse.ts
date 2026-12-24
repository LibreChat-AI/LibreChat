import type { ServerResponse } from 'node:http';

/**
 * Opens an event stream for a remote agent API response, with the headers the app's own chat
 * stream sends. `no-transform` keeps the server's `compression` middleware from gzipping the
 * stream: gzip holds small writes until the response ends, so a client that accepts gzip, as
 * the OpenAI SDKs do by default, would get every event at once. `Content-Encoding: identity`
 * does the same for a proxy that compresses, and `X-Accel-Buffering: no` for one that buffers.
 */
export function setupStreamingResponse(res: ServerResponse): void {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Content-Encoding', 'identity');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();
}

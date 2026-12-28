import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Logger } from './types';
import { SLACK_REQUEST_MAX_BYTES } from './events';

export interface WebhookReply {
  status: number;
  /** A string is sent as plain text. */
  body: object | string;
  onFinish?: () => void;
}
export interface WebhookHeaders {
  signature?: unknown;
  timestamp?: unknown;
  contentType?: unknown;
}

/**
 * Bounded readers and acknowledgement deadline for signed channel ingress. A dispatch slot is
 * taken only once a whole body arrived, so slow uploads cannot hold the capacity that signed
 * deliveries need. Unless the process sets them, one source reads at most twice the capacity at
 * once and all sources four times it, each within half the deadline.
 */
export class WebhookHTTPServer {
  private active = 0;
  private readers = new Map<string, number>();
  private reading = 0;
  constructor(
    private readonly options: {
      ready: () => boolean;
      match: (path: string) => boolean | undefined;
      capacity: number;
      /** Body-read budgets from the gateway's environment; unset ones derive from the above. */
      readers?: { source?: number; total?: number; timeoutMs?: number };
      ingress?: {
        maxBodyBytes: number;
        deadlineMs: number;
        signatureHeader: string;
        timestampHeader: string;
        failureEvent: string;
      };
      dispatch: (
        body: Buffer,
        headers: WebhookHeaders,
        interactive: boolean,
        signal: AbortSignal,
        path: string,
      ) => Promise<WebhookReply>;
      log: Logger;
    },
  ) {}

  async http(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const path = request.url?.split('?')[0] || '';
    const send = (status: number, body: object | string) => {
      const plain = typeof body === 'string';
      response.writeHead(status, {
        'Content-Type': `${plain ? 'text/plain' : 'application/json'}; charset=utf-8`,
        ...(plain && { 'X-Content-Type-Options': 'nosniff' }),
      });
      response.end(plain ? body : JSON.stringify(body));
    };
    if (request.method === 'GET' && path === '/livez') {
      send(200, { status: 'ok' });
      return;
    }
    if (request.method === 'GET' && ['/healthz', '/readyz'].includes(path)) {
      const ready = this.options.ready();
      send(ready ? 200 : 503, { status: ready ? 'ready' : 'not_ready' });
      return;
    }
    const interactive = this.options.match(path);
    if (request.method !== 'POST' || interactive === undefined) {
      // A provider posting to a wrong address would otherwise leave no trace.
      if (request.method === 'POST') this.options.log.warn('webhook_path_unmatched');
      send(404, { error: 'not_found' });
      return;
    }
    const source = request.socket.remoteAddress ?? '';
    const reading = this.readers.get(source) ?? 0;
    // Bodies are read outside the dispatch slots, under a per-source and an overall budget.
    if (
      reading >= (this.options.readers?.source ?? 2 * this.options.capacity) ||
      this.reading >= (this.options.readers?.total ?? 4 * this.options.capacity) ||
      this.active >= this.options.capacity
    ) {
      this.options.log.warn('webhook_capacity_exhausted');
      send(503, { error: 'capacity_exhausted' });
      return;
    }
    this.readers.set(source, reading + 1);
    this.reading++;
    let dispatching = false;
    const controller = new AbortController();
    const stopReading = () => {
      if (!request.complete) request.destroy();
    };
    const aborted = () => controller.abort();
    controller.signal.addEventListener('abort', stopReading, { once: true });
    request.on('aborted', aborted);
    const deadlineMs = this.options.ingress?.deadlineMs ?? 2000;
    const timeout = setTimeout(aborted, deadlineMs);
    // A signed delivery is small and arrives at once; by default half the deadline is left for
    // the answer. A configured read timeout still ends with the deadline.
    const readTimeout = setTimeout(
      aborted,
      this.options.readers?.timeoutMs ?? Math.ceil(deadlineMs / 2),
    );
    const doneReading = () => {
      this.reading--;
      const left = (this.readers.get(source) ?? 1) - 1;
      if (left > 0) this.readers.set(source, left);
      else this.readers.delete(source);
    };
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      try {
        for await (const chunk of request) {
          const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          size += bytes.length;
          if (size > (this.options.ingress?.maxBodyBytes ?? SLACK_REQUEST_MAX_BYTES)) {
            this.options.log.warn('webhook_payload_too_large');
            send(413, { error: 'payload_too_large' });
            return;
          }
          chunks.push(bytes);
          controller.signal.throwIfAborted();
        }
      } finally {
        clearTimeout(readTimeout);
        doneReading();
      }
      if (this.active >= this.options.capacity) {
        this.options.log.warn('webhook_capacity_exhausted');
        send(503, { error: 'capacity_exhausted' });
        return;
      }
      this.active++;
      dispatching = true;
      const reply = await this.options.dispatch(
        Buffer.concat(chunks),
        {
          signature: request.headers[this.options.ingress?.signatureHeader ?? 'x-slack-signature'],
          timestamp:
            request.headers[this.options.ingress?.timestampHeader ?? 'x-slack-request-timestamp'],
          contentType: request.headers['content-type'],
        },
        interactive,
        controller.signal,
        path,
      );
      controller.signal.throwIfAborted();
      if (reply.onFinish) response.once('finish', reply.onFinish);
      send(reply.status, reply.body);
    } catch {
      this.options.log.warn(this.options.ingress?.failureEvent ?? 'slack_delivery_not_accepted');
      if (!response.headersSent) send(503, { error: 'delivery_not_accepted' });
    } finally {
      clearTimeout(timeout);
      request.removeListener('aborted', aborted);
      controller.signal.removeEventListener('abort', stopReading);
      if (dispatching) this.active--;
    }
  }
}

export { WebhookHTTPServer as SlackHTTPServer };

/** Metrics stay private on the public listener: a scraper presents `METRICS_SECRET` as a bearer. */
export function scrapeAllowed(header: string | undefined, secret: string | undefined): boolean {
  const token = header?.match(/^bearer\s+(.+)$/i)?.[1];
  if (!secret || !token) return false;
  const expected = Buffer.from(secret);
  const actual = Buffer.from(token);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

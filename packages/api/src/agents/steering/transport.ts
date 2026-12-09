import { fetch } from 'undici';
import type { ReadableStream as NodeStream } from 'node:stream/web';
import type { DispatcherTimeoutOptions } from '~/utils/proxy';
import { getDirectDispatcher } from '~/utils/proxy';

/** The host attests to one direct, abortable POST without retries or redirects. */
export type BoundedSteerTransport = {
  readonly noReplay: true;
  readonly noRedirects: true;
  send(request: Request): Promise<Response>;
};

/** Borrows the existing HTTP/1 dispatcher. Neither leg owns its lifecycle. */
export function createBoundedSteerTransport(
  options: DispatcherTimeoutOptions,
): BoundedSteerTransport {
  const dispatcher = getDirectDispatcher(options);
  return {
    noReplay: true,
    noRedirects: true,
    send(request) {
      if (request.method !== 'POST' || request.body == null || request.bodyUsed) {
        throw new Error('SPEND_ROUTE');
      }
      const headers: Record<string, string> = {};
      request.headers.forEach((value, key) => {
        headers[key] = value;
      });
      // A streamed, non-idempotent POST cannot be replayed on 421 or socket loss.
      // Reset only this HTTP/1 connection, not the shared dispatcher.
      headers.connection = 'close';
      return fetch(request.url, {
        dispatcher,
        method: 'POST',
        headers,
        body: request.body as NodeStream<Uint8Array>,
        duplex: 'half',
        redirect: 'error',
        signal: request.signal,
      }) as unknown as Promise<Response>;
    },
  };
}

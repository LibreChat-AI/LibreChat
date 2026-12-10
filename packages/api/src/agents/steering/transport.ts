import { Client, buildConnector, fetch } from 'undici';
import type { ReadableStream as NodeStream } from 'node:stream/web';
import type { Dispatcher } from 'undici';
import type { DispatcherTimeoutOptions } from '~/utils/proxy';
import { getDirectDispatcher } from '~/utils/proxy';

/** The host attests to one direct, abortable POST without retries or redirects. */
export type BoundedSteerTransport = {
  readonly noReplay: true;
  readonly noRedirects: true;
  send(request: Request): Promise<Response>;
  /** The returned proof must belong to this initial POST, not a shared pool. */
  startInitial(request: Request): {
    response: Promise<Response>;
    retire(): Promise<boolean>;
  };
};

function send(request: Request, dispatcher: Dispatcher): Promise<Response> {
  if (request.method !== 'POST' || request.body == null || request.bodyUsed) {
    throw new Error('SPEND_ROUTE');
  }
  const headers: Record<string, string> = {};
  request.headers.forEach((value, key) => {
    headers[key] = value;
  });
  // A streamed, non-idempotent POST cannot be replayed on 421 or socket loss.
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
}

/** Only the initial POST owns a client. Continuation borrows the shared dispatcher. */
export function createBoundedSteerTransport(
  options: DispatcherTimeoutOptions,
  deps?: { connect: ReturnType<typeof buildConnector>; shared: Dispatcher },
): BoundedSteerTransport {
  const connect = deps?.connect ?? buildConnector({ allowH2: false });
  const shared = deps?.shared ?? getDirectDispatcher(options);
  return {
    noReplay: true,
    noRedirects: true,
    send: (request) => send(request, shared),
    startInitial(request) {
      let closed: Promise<void> | undefined;
      const client = new Client(new URL(request.url).origin, {
        headersTimeout: options.headersTimeout,
        bodyTimeout: options.bodyTimeout,
        connect(target, callback) {
          connect(target, (error, socket) => {
            if (error != null) return callback(error, null);
            closed = new Promise<void>((resolve) => socket.once('close', resolve));
            callback(null, socket);
          });
        },
      });
      return {
        response: send(request, client),
        async retire() {
          await client.destroy();
          if (closed == null) return false;
          // Await the event even when Undici has already detached the socket.
          await closed;
          return true;
        },
      };
    },
  };
}

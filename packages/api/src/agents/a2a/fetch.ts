import { Agent, fetch } from 'undici';
import { isA2AUrlAllowed } from 'librechat-data-provider';
import { createSSRFSafeUndiciConnect, isSSRFTarget } from '~/auth';

export interface A2AFetchOptions {
  /** Private `host:port` targets that may be reached. */
  allowedAddresses?: string[];
  /** Plain HTTP may go to those targets too, and not only to this machine. */
  allowInsecureHttp?: boolean;
  /** Origins a request may go to. Absent, any public one. */
  origins?: ReadonlySet<string>;
  /** Sent with every request, so only with `origins`. */
  credentials?: Readonly<Record<string, string>>;
  connectTimeoutMs: number;
  maxResponseBytes: number;
}

export type A2AFetch = typeof globalThis.fetch;

/** Our own refusal of a request, or of a response that is too large. */
export class A2AFetchError extends Error {
  constructor(
    public readonly reason: 'origin' | 'address' | 'plaintext' | 'size' | 'request' | 'event',
  ) {
    super(`A2A request blocked: ${reason}`);
    this.name = 'A2AFetchError';
  }
}

function getPort(url: URL): string {
  return url.port || (url.protocol === 'https:' ? '443' : '80');
}

export function toStream(chunks: AsyncGenerator<Uint8Array>): ReadableStream<Uint8Array> {
  return new ReadableStream({
    async pull(controller) {
      const { done, value } = await chunks.next();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    async cancel() {
      await chunks.return(undefined);
    },
  });
}

/** Ends a body that grows past the limit, whatever its headers claimed. */
async function* limit(
  body: AsyncIterable<Uint8Array | undefined>,
  maxBytes: number,
): AsyncGenerator<Uint8Array> {
  let bytes = 0;
  for await (const chunk of body) {
    bytes += chunk?.byteLength ?? 0;
    if (bytes > maxBytes) throw new A2AFetchError('size');
    if (chunk) yield chunk;
  }
}

/**
 * The only way a request leaves for a remote agent. It never follows a redirect and never uses the
 * global `fetch`. A private address is refused twice: a literal one here, since the connection
 * looks up names only, and a name's address when the connection is made.
 */
export function createA2AFetch({
  origins,
  credentials,
  allowedAddresses,
  allowInsecureHttp,
  connectTimeoutMs,
  maxResponseBytes,
}: A2AFetchOptions): A2AFetch {
  const dispatchers = new Map<string, Agent>();
  const getDispatcher = (port: string): Agent => {
    const known = dispatchers.get(port);
    if (known) return known;
    const dispatcher = new Agent({
      connect: {
        ...createSSRFSafeUndiciConnect(allowedAddresses, port),
        timeout: connectTimeoutMs,
      },
      /** The caller's signal bounds a call: a blocking one may take as long as the whole run. */
      headersTimeout: 0,
      bodyTimeout: 0,
    });
    dispatchers.set(port, dispatcher);
    return dispatcher;
  };

  const send = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : input);
    const port = getPort(url);
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new A2AFetchError('address');
    if (origins && !origins.has(url.origin)) throw new A2AFetchError('origin');
    if (isSSRFTarget(host, allowedAddresses, port)) throw new A2AFetchError('address');
    if (!isA2AUrlAllowed(url.href, { allowInsecureHttp, allowedAddresses })) {
      throw new A2AFetchError('plaintext');
    }
    const body = init?.body ?? undefined;
    if (body !== undefined && typeof body !== 'string') throw new A2AFetchError('request');

    const response = await fetch(url, {
      body,
      method: init?.method,
      headers: { ...Object.fromEntries(new Headers(init?.headers)), ...credentials },
      signal: init?.signal,
      redirect: 'error',
      dispatcher: getDispatcher(port),
    });
    return new Response(response.body && toStream(limit(response.body, maxResponseBytes)), {
      status: response.status,
      statusText: response.statusText,
      headers: [...response.headers],
    });
  };
  /** Part of the type of `fetch` where Bun's types are loaded. There is nothing to connect early. */
  return Object.assign(send, { preconnect: () => undefined });
}

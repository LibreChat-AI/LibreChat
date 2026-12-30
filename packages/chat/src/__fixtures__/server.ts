import { Stream } from './stream';

/** `held` keeps the answer back until it settles. */
export type Answer = { status?: number; body?: unknown; held?: Promise<void> };
export type Call = { route: string; body?: Record<string, unknown> };

/**
 * A LibreChat server in place of the page's network: it answers each `METHOD /path` from `routes`,
 * read as each request arrives, and 404 for the rest. Streams are written through {@link Stream}.
 */
export function serve(routes: Readonly<Record<string, Answer | undefined>>): {
  calls: Call[];
  close(): void;
} {
  const calls: Call[] = [];
  const real = { fetch: globalThis.fetch, xhr: globalThis.XMLHttpRequest };
  const install = (fetch: unknown, xhr: unknown) => {
    Object.defineProperty(globalThis, 'fetch', { value: fetch, configurable: true });
    Object.defineProperty(globalThis, 'XMLHttpRequest', {
      value: xhr,
      configurable: true,
      writable: true,
    });
  };
  Stream.opened = [];
  install(async (input: string, init?: RequestInit) => {
    const route = `${init?.method ?? 'GET'} ${new URL(input).pathname}`;
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ route, body });
    const answer = routes[route];
    await answer?.held;
    const status = answer ? (answer.status ?? 200) : 404;
    return {
      ok: status < 400,
      status,
      headers: new Headers({
        'content-type':
          typeof answer?.body === 'string' && answer.body.startsWith('event:')
            ? 'text/event-stream'
            : 'application/json',
      }),
      text: async () => answer?.body,
      json: async () => answer?.body ?? {},
    };
  }, Stream);
  return { calls, close: () => install(real.fetch, real.xhr) };
}

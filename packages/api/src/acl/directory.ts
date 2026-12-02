import { AsyncLocalStorage } from 'node:async_hooks';
import type { Dispatcher } from 'undici';
import { getOpenIdProxyDispatcher } from '~/utils/proxy';

export interface GraphClientInitOptions {
  authProvider: (done: (error: unknown, accessToken: string | null) => void) => void;
  fetchOptions?: RequestInit & {
    dispatcher: Dispatcher;
  };
}

/**
 * Build Microsoft Graph client init options for an exchanged token, attaching the shared
 * NO_PROXY-aware OpenID proxy dispatcher when a proxy environment variable is configured.
 */
export function createGraphClientOptions(
  accessToken: string,
  dispatcher: Dispatcher | undefined = getOpenIdProxyDispatcher(),
): GraphClientInitOptions {
  const authProvider: GraphClientInitOptions['authProvider'] = (done) => {
    done(null, accessToken);
  };
  if (!dispatcher) {
    return { authProvider };
  }
  return {
    authProvider,
    fetchOptions: { dispatcher },
  };
}

/** Settles even when an injected dependency ignores abort; late results cannot restart the caller. */
export async function runDirectoryOperation<T>(
  signal: AbortSignal | undefined,
  operation: () => Promise<T>,
): Promise<T> {
  if (!signal) return operation();
  signal.throwIfAborted();
  let abort: () => void = () => undefined;
  const cancelled = new Promise<never>((_resolve, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
  });
  try {
    const value = await Promise.race([
      cancelled,
      Promise.resolve().then(() => {
        signal.throwIfAborted();
        return operation();
      }),
    ]);
    signal.throwIfAborted();
    return value;
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

type DirectoryFetch = (url: string, options: RequestInit) => Promise<Response>;
interface FetchConfiguration {
  [key: symbol]: DirectoryFetch | undefined;
}

/** Install one transport wrapper per config; concurrent grants carry separate abort contexts. */
export function createDirectoryTokenRunner(
  fetchKey: symbol,
): <T>(
  config: FetchConfiguration,
  signal: AbortSignal | undefined,
  operation: () => Promise<T>,
) => Promise<T> {
  const context = new AsyncLocalStorage<AbortSignal>();
  const wrapped = new WeakMap<FetchConfiguration, DirectoryFetch>();
  return (config, signal, operation) => {
    if (!signal) return operation();
    if (config[fetchKey] !== wrapped.get(config) || !wrapped.has(config)) {
      const transport: DirectoryFetch = config[fetchKey] ?? ((url, options) => fetch(url, options));
      const scoped: DirectoryFetch = (url, options) => {
        const current = context.getStore();
        if (!current) return transport(url, options);
        return runDirectoryOperation(current, () =>
          transport(url, {
            ...options,
            signal: options.signal ? AbortSignal.any([current, options.signal]) : current,
          }),
        );
      };
      config[fetchKey] = scoped;
      wrapped.set(config, scoped);
    }
    return context.run(signal, () => runDirectoryOperation(signal, operation));
  };
}

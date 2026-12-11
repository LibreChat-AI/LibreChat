import type { ChatTransportError } from '../types';

/**
 * The host's request headers, read before every request and every stream attachment. A host
 * that signs requests with short-lived tokens may return a promise and fetch a fresh token there.
 */
export type ChatHeaders = () => Record<string, string> | Promise<Record<string, string>>;

/** The code a request carries when the host's `headers` callback threw or rejected. */
export const HEADERS_ERROR = 'ERR_HEADERS' as const;

const HEADERS_MESSAGE = 'Chat request headers could not be read';

/** The failure a request reports for a `headers` callback that threw or rejected. */
export const headersError = (cause: unknown): ChatTransportError =>
  Object.assign(new Error(HEADERS_MESSAGE), { cause, code: HEADERS_ERROR });

/** The `error` event data a stream reports for the same failure; it never carries the cause. */
export const headersFailure: { code: string; message: string } = {
  code: HEADERS_ERROR,
  message: HEADERS_MESSAGE,
};

const isPromiseLike = <T extends object>(value: T | PromiseLike<T>): value is PromiseLike<T> =>
  'then' in value && typeof value.then === 'function';

const aborted = (signal: AbortSignal): unknown =>
  signal.reason ?? Object.assign(new Error('The request was aborted'), { name: 'AbortError' });

/**
 * Hands the host's headers to `connect`: at once when the callback returns them, once they
 * resolve when it returns a promise. A callback that throws or rejects reaches `fail` instead, and
 * so does a `connect` that throws after the promise resolved, since nothing else would see it.
 * Aborting `signal` before the headers arrive, the callback itself included, calls `cancel` and
 * nothing else, so no connection opens after it.
 */
export function withHeaders(
  read: ChatHeaders,
  signal: AbortSignal,
  handlers: {
    connect: (fields: Record<string, string>) => void;
    fail: (error: unknown) => void;
    cancel: () => void;
  },
): void {
  let result: ReturnType<ChatHeaders>;
  try {
    result = read();
  } catch (error) {
    handlers.fail(error);
    return;
  }
  if (signal.aborted) {
    /** Consumed so a promise the callback left behind cannot reject unhandled. */
    if (isPromiseLike(result)) result.then(undefined, () => undefined);
    handlers.cancel();
    return;
  }
  if (!isPromiseLike(result)) {
    handlers.connect(result);
    return;
  }
  let settled = false;
  const settle = (): boolean => {
    if (settled) return false;
    settled = true;
    signal.removeEventListener('abort', abort);
    return true;
  };
  const abort = (): void => {
    if (settle()) handlers.cancel();
  };
  signal.addEventListener('abort', abort, { once: true });
  result.then(
    (fields) => {
      if (!settle()) return;
      try {
        handlers.connect(fields);
      } catch (error) {
        handlers.fail(error);
      }
    },
    (error: unknown) => {
      if (settle()) handlers.fail(error);
    },
  );
}

/**
 * Reads the host's headers for one request. Rejects with a {@link HEADERS_ERROR} error when the
 * callback throws or rejects, and with the abort reason when `signal` aborts first.
 */
export function readHeaders(
  read: ChatHeaders,
  signal?: AbortSignal,
): Promise<Record<string, string>> {
  if (signal?.aborted === true) {
    return Promise.reject(aborted(signal));
  }
  const guard = signal ?? new AbortController().signal;
  return new Promise((resolve, reject) => {
    withHeaders(read, guard, {
      connect: resolve,
      fail: (error) => reject(headersError(error)),
      cancel: () => reject(aborted(guard)),
    });
  });
}

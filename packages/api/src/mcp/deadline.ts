import { SdkError, SdkErrorCode } from '@modelcontextprotocol/client';
import type { RequestOptions } from '@modelcontextprotocol/client';

/** How long one tool call may take while the server reports progress, unless `maxTimeout` says so. */
export const DEFAULT_MAX_TOOL_TIMEOUT = 10 * 60_000;

/** How long a server may stay silent in a tool call, unless `timeout` says so. */
export const DEFAULT_TOOL_TIMEOUT = 60_000;

/**
 * Makes each progress report start the request's timeout again. The SDK asks a server for progress
 * only when there is a handler, and without one it ignores `resetTimeoutOnProgress`.
 */
export const RESET_ON_PROGRESS: Pick<RequestOptions, 'onprogress' | 'resetTimeoutOnProgress'> = {
  onprogress: () => undefined,
  resetTimeoutOnProgress: true,
};

/**
 * Runs one request that progress reports keep alive, for at most `limit` ms. The limit ends it
 * through its signal, so that the server is told to stop: the SDK's own `maxTotalTimeout` only
 * gives up waiting. The timer ends with the request, because the SDK would cancel a finished one.
 */
export async function withDeadline<T>(
  limit: number,
  parent: AbortSignal | undefined,
  request: (options: RequestOptions) => Promise<T>,
): Promise<T> {
  const deadline = new AbortController();
  const timer = setTimeout(
    () =>
      deadline.abort(
        new SdkError(SdkErrorCode.RequestTimeout, 'Maximum total timeout exceeded', {
          maxTotalTimeout: limit,
        }),
      ),
    limit,
  );
  const signal = parent ? AbortSignal.any([parent, deadline.signal]) : deadline.signal;
  try {
    return await request({ ...RESET_ON_PROGRESS, signal });
  } finally {
    clearTimeout(timer);
  }
}

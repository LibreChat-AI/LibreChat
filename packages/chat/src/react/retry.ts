import { useCallback, useEffect, useRef, useState } from 'react';
import type { ErrorCardAction } from '@librechat/client';
import type { ReactNode } from 'react';

/** The HTTP status a failed request carried, from Axios-like or plain error objects. */
export function errorStatus(error: unknown): number | undefined {
  if (error == null || typeof error !== 'object') return undefined;
  const obj = error as { response?: { status?: unknown }; status?: unknown; statusCode?: unknown };
  if (typeof obj.response?.status === 'number') return obj.response.status;
  if (typeof obj.status === 'number') return obj.status;
  if (typeof obj.statusCode === 'number') return obj.statusCode;
  return undefined;
}

/** HTTP 403 and 404 mean access was refused or the target is missing, so Retry cannot help. */
export function isDeniedError(error: unknown): boolean {
  const status = errorStatus(error);
  return status === 403 || status === 404;
}

export interface RetryLoadOptions {
  isError: boolean;
  error?: unknown;
  isFetching?: boolean;
  active?: boolean;
  scope?: string;
  retry?: () => unknown;
  didFail?: (result: unknown) => boolean;
}

export interface RetryLoad {
  visible: boolean;
  error: unknown;
  isRetrying: boolean;
  manualRetryFailed: boolean;
  canRetry: boolean;
  run: () => void;
  action: (label: ReactNode) => ErrorCardAction | undefined;
}

/**
 * Shared failed-load state for `packages/chat` surfaces: keeps the error card mounted while a
 * manual retry runs so focus and scroll hold steady, sends one request at a time, omits Retry on
 * 403/404, shows the refresh hint after a failed manual retry, and clears when `scope` changes or
 * `active` turns false.
 */
export function useRetryLoad({
  isError,
  error,
  isFetching = false,
  active = true,
  scope,
  retry,
  didFail,
}: RetryLoadOptions): RetryLoad {
  const [state, setState] = useState<{
    scope: string | undefined;
    busy: boolean;
    manualRetryFailed: boolean;
  }>({ scope, busy: false, manualRetryFailed: false });

  const busy = state.scope === scope && state.busy;
  const manualRetryFailed = state.scope === scope && state.manualRetryFailed;
  const seen = useRef<{ scope: string | undefined; failed: boolean; error: unknown }>({
    scope,
    failed: false,
    error: undefined,
  });

  if (seen.current.scope !== scope || !active) {
    seen.current = { scope, failed: false, error: undefined };
  }
  if (active && isError) {
    seen.current = { scope, failed: true, error };
  } else if (!busy && !isFetching) {
    seen.current = { scope, failed: false, error: undefined };
  }

  const visible = active && (isError || seen.current.failed);
  const effectiveError = isError ? error : seen.current.error;
  const canRetry = retry != null && !isDeniedError(effectiveError);

  const epoch = useRef(0);
  const inFlight = useRef(false);
  const manual = useRef<'idle' | 'started' | 'fetching'>('idle');
  const latest = useRef({ retry, didFail, isFetching, canRetry, scope });
  latest.current = { retry, didFail, isFetching, canRetry, scope };

  useEffect(() => {
    epoch.current += 1;
    inFlight.current = false;
    manual.current = 'idle';
    setState({ scope, busy: false, manualRetryFailed: false });
    return () => {
      epoch.current += 1;
      inFlight.current = false;
      manual.current = 'idle';
    };
  }, [scope, active]);

  useEffect(() => {
    if (manual.current === 'started' && isFetching) {
      manual.current = 'fetching';
      return;
    }
    if (manual.current === 'fetching' && !isFetching) {
      manual.current = 'idle';
      if (!isError) seen.current = { scope, failed: false, error: undefined };
      setState({ scope, busy: false, manualRetryFailed: isError && !isDeniedError(error) });
    } else if (!visible && (busy || manualRetryFailed)) {
      setState({ scope, busy: false, manualRetryFailed: false });
    }
  }, [isFetching, isError, error, visible, busy, manualRetryFailed, scope]);

  const run = useCallback(() => {
    const cur = latest.current;
    if (inFlight.current || cur.isFetching || !cur.canRetry || cur.retry == null) return;
    const token = epoch.current;
    const runScope = cur.scope;
    let result: unknown;
    try {
      result = cur.retry();
    } catch (err) {
      seen.current = { scope: runScope, failed: true, error: err };
      setState({ scope: runScope, busy: false, manualRetryFailed: !isDeniedError(err) });
      return;
    }
    if (result == null || typeof (result as PromiseLike<unknown>).then !== 'function') {
      manual.current = 'started';
      return;
    }
    inFlight.current = true;
    setState((prev) => ({
      scope: runScope,
      busy: true,
      manualRetryFailed: prev.scope === runScope ? prev.manualRetryFailed : false,
    }));
    Promise.resolve(result).then(
      (res) => {
        if (epoch.current !== token) return;
        inFlight.current = false;
        const obj =
          res != null && typeof res === 'object' ? (res as Record<string, unknown>) : null;
        const settled = latest.current.didFail != null || (obj != null && 'isError' in obj);
        if (!settled) {
          setState((prev) => ({
            scope: runScope,
            busy: false,
            manualRetryFailed: prev.scope === runScope ? prev.manualRetryFailed : false,
          }));
          return;
        }
        const failed = latest.current.didFail ? latest.current.didFail(res) : obj?.isError === true;
        const resErr = obj?.error;
        if (!failed) {
          seen.current = { scope: runScope, failed: false, error: undefined };
        } else if (resErr !== undefined) {
          seen.current = { scope: runScope, failed: true, error: resErr };
        }
        setState({
          scope: runScope,
          busy: false,
          manualRetryFailed: failed && !isDeniedError(resErr ?? seen.current.error),
        });
      },
      (err: unknown) => {
        if (epoch.current !== token) return;
        inFlight.current = false;
        seen.current = { scope: runScope, failed: true, error: err };
        setState({ scope: runScope, busy: false, manualRetryFailed: !isDeniedError(err) });
      },
    );
  }, []);

  const isRetrying = busy || (visible && isFetching);
  const action = useCallback(
    (label: ReactNode): ErrorCardAction | undefined =>
      canRetry ? { label, onClick: run, 'aria-busy': isRetrying } : undefined,
    [canRetry, isRetrying, run],
  );

  return { visible, error: effectiveError, isRetrying, manualRetryFailed, canRetry, run, action };
}

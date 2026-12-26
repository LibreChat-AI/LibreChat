import { useCallback, useRef } from 'react';
import { isAxiosError } from 'axios';

/** Answers that say what is on screen is no longer this person's to see or use. */
const GONE = [401, 403, 404, 410];

interface Read<T> {
  data?: T;
  error: unknown;
  isError: boolean;
}

interface Reload<T> extends Read<T> {
  isFetching: boolean;
  refetch: (options: { cancelRefetch: boolean }) => Promise<Read<T>>;
}

/**
 * Whether a read failed as far as the screen is concerned. A reload that fails keeps what is
 * already shown, unless its answer says that access or the record is gone.
 */
export function failedRead({ data, error, isError }: Read<unknown>): boolean {
  if (!isError) return false;
  return data === undefined || (isAxiosError(error) && GONE.includes(error.response?.status ?? 0));
}

/**
 * What an action may act on. A reload leaves the screen and its buttons as they are, so the
 * returned function waits for one that is running, or repeats a failed one, before it answers.
 * React Query re-renders only for what a render read, so the flags are read here on every
 * render: first read at the click, `isFetching` would be the one of an older render.
 */
export function useReload<T>({ data, isError, isFetching, refetch }: Reload<T>): () => Promise<T> {
  const latest = useRef({ data, isError, isFetching, refetch });
  latest.current = { data, isError, isFetching, refetch };
  return useCallback(async () => {
    const shown = latest.current;
    if (!shown.isFetching && !shown.isError && shown.data !== undefined) return shown.data;
    const next = await shown.refetch({ cancelRefetch: false });
    if (next.isError || next.data === undefined) throw next.error ?? new Error('Read unavailable');
    return next.data;
  }, []);
}

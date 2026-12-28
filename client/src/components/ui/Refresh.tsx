import { useEffect, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { cn } from '~/utils';

/** The least time a Refresh or Retry stays disabled, so a fast answer cannot be re-requested at once. */
export const HOLD = 1000;

/** A Refresh or Retry button's icon, turning while its request runs (the trace viewer's refresh). */
export default function Refresh({ spinning }: { spinning: boolean }) {
  return (
    <RefreshCw
      aria-hidden="true"
      className={cn('size-4 shrink-0', spinning && 'animate-spin motion-reduce:animate-none')}
    />
  );
}

/** Refetches a query for a Refresh or Retry button: `busy` stays on while it runs and for at
 *  least `HOLD`, and a click while busy sends nothing. `failed` is the query's error, kept
 *  through a refetch (a query with no data drops its error when it starts one), so a notice
 *  stays put until the new answer arrives. `scope` names what the query asks about: a fetch for
 *  another scope starts clean instead of inheriting the last one's error. A `quiet` button is busy
 *  only for its own request, so a background reload of the query leaves it as it is. */
export function useRefresh(
  query: { isError: boolean; isFetching: boolean; refetch: () => unknown },
  scope?: string,
  { quiet = false }: { quiet?: boolean } = {},
) {
  const settled = useRef({ scope, error: query.isError });
  if (settled.current.scope !== scope) settled.current = { scope, error: false };
  if (!query.isFetching) settled.current.error = query.isError;
  const failed = query.isError || (query.isFetching && settled.current.error);
  const [held, setHeld] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => () => clearTimeout(timer.current), []);
  const [asked, setAsked] = useState(false);
  const busy = held || (quiet ? asked : query.isFetching);
  const run = () => {
    if (timer.current != null || (!quiet && query.isFetching)) return;
    setHeld(true);
    setAsked(true);
    timer.current = setTimeout(() => {
      timer.current = undefined;
      setHeld(false);
    }, HOLD);
    void Promise.resolve(query.refetch()).finally(() => setAsked(false));
  };
  return { busy, failed, run };
}

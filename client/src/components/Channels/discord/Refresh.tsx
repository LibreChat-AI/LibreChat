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
 *  least `HOLD`, and a click while busy sends nothing. */
export function useRefresh(query: { isFetching: boolean; refetch: () => unknown }) {
  const [held, setHeld] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => () => clearTimeout(timer.current), []);
  const busy = held || query.isFetching;
  const run = () => {
    if (timer.current != null || query.isFetching) return;
    setHeld(true);
    timer.current = setTimeout(() => {
      timer.current = undefined;
      setHeld(false);
    }, HOLD);
    void query.refetch();
  };
  return { busy, run };
}

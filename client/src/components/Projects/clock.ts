import { useEffect, useMemo, useState } from 'react';
import { useAtomValue } from 'jotai';
import type { ResolvedTimestamp } from './format';
import { localDayStartAtom, useFreshLocalDay } from '~/components/Conversations/facets';
import { getNextRelativeDateDelayMs } from './format';

const BOUNDARY_BUFFER_MS = 50;

/**
 * Returns a `Date` that advances at each displayed relative-time boundary
 * (minute, hour, and local midnight) and when the tab becomes visible again,
 * without running timers while every item is older than today.
 */
export function useRelativeClock(timestamps: ReadonlyArray<ResolvedTimestamp | null>): Date {
  useFreshLocalDay();
  const dayStart = useAtomValue(localDayStartAtom);
  const [tick, setTick] = useState(() => Date.now());

  const { now, nextDelay } = useMemo(() => {
    const current = new Date(Math.max(dayStart, tick, Date.now()));
    return {
      now: current,
      nextDelay: getNextRelativeDateDelayMs(timestamps, current),
    };
  }, [dayStart, tick, timestamps]);

  useEffect(() => {
    if (nextDelay == null) {
      return;
    }

    const timer = setTimeout(() => {
      setTick(Date.now());
    }, nextDelay + BOUNDARY_BUFFER_MS);

    const syncOnVisible = () => {
      if (document.visibilityState === 'visible') {
        setTick(Date.now());
      }
    };
    document.addEventListener('visibilitychange', syncOnVisible);

    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', syncOnVisible);
    };
  }, [nextDelay, now]);

  return now;
}

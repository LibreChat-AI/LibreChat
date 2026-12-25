import { useEffect, useLayoutEffect, useRef } from 'react';
import type { TArtifactCheck, TArtifactCheckRequest } from 'librechat-data-provider';
import type { RefObject } from 'react';

/**
 * Between two checks, less some spread so that pages do not ask together. With the 10 seconds that
 * a server remembers a link, what is withdrawn is gone within 30.
 */
const EVERY_MS = 15_000;
const SPREAD_MS = 2_000;
/** Coming back to a window can happen many times in a row. */
const BACK_MS = 2_000;

/** How an open page stays with the link that it was opened by. */
export interface Follow {
  ask: (shown: TArtifactCheckRequest) => Promise<TArtifactCheck>;
  /** The link has ended: the page takes the artifact off the screen. */
  onGone: () => void;
  /** The link works and now shows something else. */
  onReplaced: () => void;
}

/** The places of the page on the screen. */
export interface Places {
  /** The addresses of what they show. */
  shown: () => string[];
  /** Asks again for the places that show one of these. */
  renew: (addresses: string[]) => void;
}

/**
 * Asks, while the page can be seen, whether it may go on showing what it shows. Only a definite
 * answer takes something away: without one, offline or with a busy server, it asks again later.
 */
export default function useFollow(
  follow: Follow | undefined,
  page: string,
  places: RefObject<Places | null>,
): void {
  const latest = useRef(follow);
  useLayoutEffect(() => {
    latest.current = follow;
  }, [follow]);
  const isFollowing = follow !== undefined;

  useEffect(() => {
    if (!isFollowing) {
      return;
    }
    let timer: number | undefined;
    let askedAt = 0;
    let isAsking = false;
    let isOver = false;

    const wait = () => {
      window.clearTimeout(timer);
      if (!isOver) {
        timer = window.setTimeout(() => void ask(), EVERY_MS - Math.random() * SPREAD_MS);
      }
    };
    const ask = async (): Promise<void> => {
      if (isOver || isAsking || document.visibilityState === 'hidden') {
        return;
      }
      isAsking = true;
      askedAt = Date.now();
      window.clearTimeout(timer);
      const addresses = places.current?.shown() ?? [];
      try {
        const answer = await latest.current?.ask({ page, places: addresses });
        if (isOver || !answer) {
          return;
        }
        if (answer.page === 'gone') {
          isOver = true;
          latest.current?.onGone();
        } else if (answer.page === 'replaced') {
          latest.current?.onReplaced();
        } else if (answer.stale.length > 0) {
          places.current?.renew(answer.stale.map((index) => addresses[index]));
        }
      } catch {
        /** Nothing was learned, so nothing changes. */
      } finally {
        isAsking = false;
        wait();
      }
    };
    const back = () => {
      if (Date.now() - askedAt >= BACK_MS) {
        void ask();
      }
    };
    const again = () => void ask();

    wait();
    window.addEventListener('focus', back);
    window.addEventListener('online', again);
    document.addEventListener('visibilitychange', again);
    return () => {
      isOver = true;
      window.clearTimeout(timer);
      window.removeEventListener('focus', back);
      window.removeEventListener('online', again);
      document.removeEventListener('visibilitychange', again);
    };
  }, [isFollowing, page, places]);
}

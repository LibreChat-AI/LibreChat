import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { QueryKeys } from 'librechat-data-provider';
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

/** An answer, with what the places showed when it was asked. */
type Seen = TArtifactCheck & { addresses: string[] };

/**
 * Asks, while the page can be seen, whether it may go on showing what it shows. Only a definite
 * answer takes something away: without one, offline or with a busy server, it asks again later.
 */
export default function useFollow(
  follow: Follow | undefined,
  page: string,
  places: RefObject<Places | null>,
): void {
  /** The page whose link has ended: nothing more is asked about it. */
  const [ended, setEnded] = useState<string>();
  /** One for each open page, so that pages do not ask together. */
  const [every] = useState(() => EVERY_MS - Math.random() * SPREAD_MS);

  useQuery<Seen | null>(
    [QueryKeys.artifactCheck, page],
    async () => {
      /** A page that nobody sees is also told that the network is back. */
      if (!follow || document.visibilityState === 'hidden') {
        return null;
      }
      const addresses = places.current?.shown() ?? [];
      /** A check that fails is not an error for the app: nothing was learned. */
      const answer = await follow.ask({ page, places: addresses }).catch(() => null);
      return answer && { ...answer, addresses };
    },
    {
      enabled: follow !== undefined && ended !== page,
      /** A page that has just been loaded is not asked about. */
      initialData: null,
      refetchOnMount: false,
      cacheTime: 0,
      staleTime: BACK_MS,
      retry: false,
      refetchInterval: every,
      refetchOnWindowFocus: true,
      refetchOnReconnect: 'always',
      onSuccess: (seen) => {
        if (!seen) {
          return;
        }
        if (seen.page === 'gone') {
          setEnded(page);
          follow?.onGone();
        } else if (seen.page === 'replaced') {
          follow?.onReplaced();
        } else if (seen.stale.length > 0) {
          places.current?.renew(seen.stale.map((index) => seen.addresses[index]));
        }
      },
    },
  );
}

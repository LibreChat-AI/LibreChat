import { useEffect, useState } from 'react';

function readMatches(query: string): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia(query).matches;
}

/**
 * Resolves the query on the FIRST render rather than after a passive effect.
 * Callers that branch once at mount — freezing an entrance animation, picking
 * a layout before paint — read the deferred value as "no match" and never see
 * the correction, which is how `prefers-reduced-motion` came to be ignored.
 */
export default function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => readMatches(query));

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return;
    }
    const media = window.matchMedia(query);
    if (media.matches !== matches) {
      setMatches(media.matches);
    }
    /** A print lays the page out at the paper's width, which is not the reader's viewport:
     *  following it would close a sidebar or dock a panel behind the print dialog. A real
     *  change made meanwhile is read once the print is over. Listening for that only when a
     *  change was held keeps the many callers of this hook off the window. */
    const listener = () => {
      if (window.matchMedia('print').matches) {
        window.addEventListener('afterprint', listener, { once: true });
        return;
      }
      setMatches(media.matches);
    };
    media.addEventListener('change', listener);
    return () => {
      media.removeEventListener('change', listener);
      window.removeEventListener('afterprint', listener);
    };
  }, [matches, query]);

  return matches;
}

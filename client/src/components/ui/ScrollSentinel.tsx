import { useEffect, useRef, useState } from 'react';
import ListLoading from './ListLoading';

/**
 * The end of a paginated list: asks for the next page as it scrolls into reach, so a
 * list loads the way the conversation list does instead of behind a "Load more" button.
 *
 * Observes against the viewport, which still respects every clipping scroll ancestor,
 * so it works in a page, a panel or a dialog without being handed the scroll container.
 * The observer is rebuilt once each page settles: one that is still in reach (a short
 * page that did not fill the view) reports that immediately and the list keeps filling.
 */
export default function ScrollSentinel({
  onReach,
  hasMore,
  loading,
  disabled = false,
}: {
  onReach: () => void;
  hasMore: boolean;
  loading: boolean;
  /** Stop asking, for example after a failed page, until the caller retries. */
  disabled?: boolean;
}) {
  const [node, setNode] = useState<HTMLDivElement | null>(null);
  const onReachRef = useRef(onReach);
  onReachRef.current = onReach;
  const active = hasMore && !loading && !disabled;

  useEffect(() => {
    if (node == null || !active || typeof IntersectionObserver === 'undefined') {
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[entries.length - 1]?.isIntersecting) {
          onReachRef.current();
        }
      },
      { rootMargin: '400px 0px' },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [node, active]);

  if (!hasMore) {
    return null;
  }
  return (
    <div ref={setNode} className="flex min-h-10 justify-center py-3">
      {loading && <ListLoading />}
    </div>
  );
}

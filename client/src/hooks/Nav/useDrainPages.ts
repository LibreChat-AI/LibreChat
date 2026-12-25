import { useEffect } from 'react';

/**
 * Loads every remaining page while `active`, one request at a time. For a picker whose
 * options live in a popover the app does not own: opening it fetches what the list still
 * lacks, so search and scrolling cover every option without a "Load more" control.
 * Stops on a failed page until the caller's query is retried.
 */
export default function useDrainPages({
  active,
  hasNextPage,
  isFetchingNextPage,
  isError,
  fetchNextPage,
}: {
  active: boolean;
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  isError: boolean;
  fetchNextPage: () => unknown;
}) {
  useEffect(() => {
    if (!active || !hasNextPage || isFetchingNextPage || isError) {
      return;
    }
    fetchNextPage();
  }, [active, hasNextPage, isFetchingNextPage, isError, fetchNextPage]);
}

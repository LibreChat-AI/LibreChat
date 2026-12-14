import { useRef } from 'react';
import { Alert } from '@librechat/client';
import { ListingCursorErrorCodes } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import { useLocalize } from '~/hooks';
import Retry from './Retry';

/** A failed load, under the rows already loaded when there are any; Retry asks again. */
export default function PageError({
  message,
  retry = 'com_ui_retry',
  busy,
  onRetry,
}: {
  message: TranslationKeys;
  /** What the retry does, when a plain Retry would be ambiguous beside another one. */
  retry?: TranslationKeys;
  busy: boolean;
  onRetry: () => void;
}) {
  const localize = useLocalize();
  return (
    <Alert variant="error" className="mt-3">
      <div className="flex w-full flex-wrap items-center justify-between gap-2">
        <span>{localize(message)}</span>
        <Retry working={busy} label={retry} onClick={onRetry} />
      </div>
    </Alert>
  );
}

type Paged = {
  refetch: () => Promise<{ isError: boolean }>;
  fetchNextPage: () => Promise<{ isError: boolean; error?: unknown }>;
  /** When the query last loaded successfully; a later success means the failed page is history. */
  dataUpdatedAt: number;
};

/** The server rejected the cursor itself: no retry of that page can succeed. */
const rejected = (error: unknown): boolean =>
  (error as { response?: { data?: { error?: unknown } } } | null)?.response?.data?.error ===
  ListingCursorErrorCodes.ORDERING_MISMATCH;

/**
 * React Query 4 cannot tell a failed next page from a failed background refresh, so the page
 * request is remembered: Retry asks for that page again only when it was the one that failed,
 * for the same query (`key`, e.g. the filters), and only while nothing has loaded since. When
 * the server rejected the cursor as out of date, Retry calls `restart` to walk from the first page.
 */
export function usePageRetry(query: Paged, key = '', restart?: () => Promise<unknown>) {
  const failed = useRef<{ key: string; at: number; stale: boolean } | null>(null);
  const next = async () => {
    const result = await query.fetchNextPage();
    failed.current = result.isError
      ? { key, at: query.dataUpdatedAt, stale: rejected(result.error) }
      : null;
  };
  const retry = async () => {
    const page = failed.current;
    if (page != null && page.key === key && page.at === query.dataUpdatedAt) {
      if (page.stale && restart) {
        failed.current = null;
        await restart();
        return;
      }
      return next();
    }
    const result = await query.refetch();
    if (!result.isError) {
      failed.current = null;
    }
  };
  return { next, retry };
}

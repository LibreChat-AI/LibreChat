import { useRef } from 'react';
import { Alert, Button, Spinner } from '@librechat/client';
import type { TranslationKeys } from '~/hooks';
import { useLocalize } from '~/hooks';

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
        <Button type="button" size="sm" variant="outline" disabled={busy} onClick={onRetry}>
          {busy && <Spinner className="size-4" />}
          {localize(retry)}
        </Button>
      </div>
    </Alert>
  );
}

type Paged = {
  refetch: () => Promise<{ isError: boolean }>;
  fetchNextPage: () => Promise<{ isError: boolean }>;
};

/**
 * React Query 4 cannot tell a failed next page from a failed background refresh, so the page
 * request is remembered: Retry asks for that page again only when it was the one that failed,
 * for the same query (`key`, e.g. the filters), and any later success clears it.
 */
export function usePageRetry(query: Paged, key = '') {
  const failed = useRef<string | null>(null);
  const next = async () => {
    const result = await query.fetchNextPage();
    failed.current = result.isError ? key : null;
  };
  const retry = async () => {
    if (failed.current === key) {
      return next();
    }
    const result = await query.refetch();
    if (!result.isError) {
      failed.current = null;
    }
  };
  return { next, retry };
}

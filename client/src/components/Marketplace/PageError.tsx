import { Alert, Button, Spinner } from '@librechat/client';
import type { TranslationKeys } from '~/hooks';
import { useLocalize } from '~/hooks';

/** A failed next page, shown under the rows already loaded; Retry asks for that page again. */
export default function PageError({
  message,
  busy,
  onRetry,
}: {
  message: TranslationKeys;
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
          {localize('com_ui_retry')}
        </Button>
      </div>
    </Alert>
  );
}

import { useEffect, useRef } from 'react';
import SkillState from '~/components/Skills/display/SkillState';
import Refresh, { useRefresh } from '~/components/ui/Refresh';
import { isUnavailableError } from '~/utils';
import { ErrorCard } from '~/components/ui';
import { useLocalize } from '~/hooks';

/** The ids focus moves to when a dialog's item cannot be shown. */
export const RETRY_ID = 'unopened-retry';
export const CLOSE_ID = 'editor-close';

interface Loaded {
  isError: boolean;
  isFetching: boolean;
  error: unknown;
  refetch: () => unknown;
}

/** Why the item a page or dialog asks for is not there. `settled` stays on while a retry runs, so
 *  the notice does not give way to the loading placeholder. */
export function useUnopened(query: Loaded, scope?: string) {
  const retry = useRefresh(
    {
      isError: query.isError,
      isFetching: query.isFetching,
      refetch: () => void query.refetch(),
    },
    scope,
  );
  const gone = useRef(false);
  if (!query.isFetching) {
    gone.current = isUnavailableError(query.error);
  }
  return { retry, settled: retry.failed, failed: retry.failed && !gone.current };
}

/** Moves focus to `id` once it can take it, unless the person has put it somewhere else. */
export function useRestFocus(id: string | undefined, ready: boolean) {
  useEffect(() => {
    if (!id || !ready) {
      return;
    }
    const active = document.activeElement;
    if (active == null || active === document.body || active.getAttribute('role') === 'dialog') {
      document.getElementById(id)?.focus();
    }
  }, [id, ready]);
}

/** A load that failed and can be asked again. */
export function LoadError({
  message,
  retry,
}: {
  message: string;
  retry: ReturnType<typeof useRefresh>;
}) {
  const localize = useLocalize();
  return (
    <ErrorCard
      message={message}
      action={{
        id: RETRY_ID,
        label: (
          <>
            <Refresh spinning={retry.busy} />
            {localize('com_ui_retry')}
          </>
        ),
        onClick: retry.run,
        disabled: retry.busy,
        'aria-busy': retry.busy,
      }}
    />
  );
}

/** An item that is gone or no longer shared. The page or dialog title already names it. */
export function NotFound() {
  const localize = useLocalize();
  return <SkillState variant="error" description={localize('com_ui_unavailable_description')} />;
}

import { TriangleAlert } from 'lucide-react';
import { RetryableError, Spinner } from '@librechat/client';
import useDrawerViewport from '~/hooks/Nav/useDrawerViewport';
import OpenSidebar from './Menus/OpenSidebar';
import { useLocalize } from '~/hooks';

/** Stands in for the chat until it can be shown: loading, or failed with a way to ask again. */
export default function Pending({
  failed,
  retrying,
  onRetry,
}: {
  failed: boolean;
  /** The reader asked again. The error stays while that runs, so Retry keeps keyboard focus. */
  retrying: boolean;
  onRetry: () => void;
}) {
  const localize = useLocalize();
  const drawer = useDrawerViewport();
  return (
    <div className="bg-surface-canvas relative flex min-h-0 w-full flex-1 items-center justify-center">
      {drawer && (
        <div className="absolute start-0 top-0 flex h-[3.25rem] items-center p-2">
          <OpenSidebar testId="pending-open-sidebar-button" />
        </div>
      )}
      {failed || retrying ? (
        <RetryableError
          icon={TriangleAlert}
          title={localize('com_ui_chat_load_error')}
          onRetry={onRetry}
          isRetrying={!failed}
          /** The requests have already been repeated by the time this shows. */
          autoRetry={false}
          labels={{
            retry: localize('com_ui_retry'),
            retrying: localize('com_agents_error_retrying'),
            countdown: () => '',
          }}
        />
      ) : (
        <div role="status">
          <Spinner tone="primary" />
          <span className="sr-only">{localize('com_ui_loading')}</span>
        </div>
      )}
    </div>
  );
}

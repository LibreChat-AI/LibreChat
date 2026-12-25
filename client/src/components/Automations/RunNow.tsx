import { Play } from 'lucide-react';
import { Alert, Button } from '@librechat/client';
import { canRunSubscriptionManually } from 'librechat-data-provider';
import type { Subscription } from 'librechat-data-provider';
import { useEventReceipt, useEventRun } from '~/data-provider/Events';
import GuardedLink from '~/components/Workspace/Page/GuardedLink';
import { useLocalize } from '~/hooks';

/** Why a requested run did not start, in one sentence: the receipt has no second line. */
const refusedLabels = {
  skipped_overlap: 'com_ui_events_activity_run_skipped',
  skipped_balance: 'com_ui_events_activity_run_skipped_balance',
  skipped_cap: 'com_ui_events_activity_run_skipped_cap',
  refused: 'com_ui_events_activity_run_refused',
} as const;

export default function RunNow({
  subscription,
  granted,
  disabled,
}: {
  subscription: Subscription;
  granted: boolean;
  disabled: boolean;
}) {
  const localize = useLocalize();
  const run = useEventRun(subscription.id);
  const { receipt, checking } = useEventReceipt(subscription.id, run.data?.key);
  const eligible = granted && canRunSubscriptionManually(subscription);
  const busy = run.isLoading || checking;
  if (!eligible && run.data == null) return null;
  return (
    <div className="flex flex-col items-start gap-2">
      {eligible && (
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={disabled || busy}
          aria-busy={busy}
          onClick={() => run.mutate(subscription.revision)}
        >
          <Play className="size-4" aria-hidden="true" />
          {localize('com_ui_schedule_run_now')}
        </Button>
      )}
      {checking && <p role="status">{localize('com_ui_events_run_queued')}</p>}
      {receipt?.status === 'admitted' && (
        <p role="status">
          <GuardedLink
            className="underline underline-offset-2"
            to={`/c/${encodeURIComponent(receipt.conversationId)}`}
          >
            {localize('com_ui_events_run_open')}
          </GuardedLink>
        </p>
      )}
      {(receipt?.status === 'skipped_balance' ||
        receipt?.status === 'skipped_cap' ||
        receipt?.status === 'skipped_overlap' ||
        receipt?.status === 'refused') && (
        <p role="status">{localize(refusedLabels[receipt.status])}</p>
      )}
      {run.isSuccess &&
        !checking &&
        (receipt == null || receipt.status === 'pending' || receipt.status === 'unconfirmed') && (
          <p role="status">{localize('com_ui_events_manual_unconfirmed')}</p>
        )}
      {run.isError && <Alert variant="error">{localize('com_ui_events_manual_queue_error')}</Alert>}
    </div>
  );
}

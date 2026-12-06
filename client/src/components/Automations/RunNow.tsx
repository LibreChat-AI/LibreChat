import { Play } from 'lucide-react';
import { Alert, Button } from '@librechat/client';
import { canRunSubscriptionManually } from 'librechat-data-provider';
import type { Subscription } from 'librechat-data-provider';
import { useEventRun } from '~/data-provider/Events';
import { useLocalize } from '~/hooks';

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
  if (!granted || !canRunSubscriptionManually(subscription)) return null;
  return (
    <div className="flex flex-col items-start gap-2">
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={disabled || run.isLoading}
        aria-busy={run.isLoading}
        onClick={() => run.mutate(subscription.revision)}
      >
        <Play className="size-4" aria-hidden="true" />
        {localize('com_ui_schedule_run_now')}
      </Button>
      {run.isSuccess && <p role="status">{localize('com_ui_events_run_queued')}</p>}
      {run.isError && <Alert variant="error">{localize('com_ui_events_run_refused')}</Alert>}
    </div>
  );
}

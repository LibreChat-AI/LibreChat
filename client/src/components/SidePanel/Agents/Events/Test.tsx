import { useId, useState } from 'react';
import { Chip, Alert, Radio, Button, OGDialog, OGDialogTemplate } from '@librechat/client';
import type { AgentEventType, Subscription } from 'librechat-data-provider';
import type { MutableRefObject } from 'react';
import { useEventTest } from '~/data-provider/Events';
import { eventLabels, skipLabels } from './labels';
import { useLocalize } from '~/hooks';

/** Runs a sample of one of the subscription's event types through its rules, and shows what it would do. */
export function TestPanel({ subscription }: { subscription: Subscription }) {
  const localize = useLocalize();
  const id = useId();
  const [type, setType] = useState<string>(subscription.events[0] ?? '');
  const test = useEventTest(subscription.id);
  const labelOf = (value: string) =>
    value in eventLabels ? localize(eventLabels[value as AgentEventType]) : value;
  const result = test.data;
  const known = result?.reason != null ? skipLabels[result.reason] : undefined;
  let reason: string | null = null;
  if (known != null) reason = localize(known);
  else if (result?.reason != null)
    reason = localize('com_ui_events_activity_reason_unknown', { 0: result.reason });
  return (
    <div className="space-y-3">
      <p className="text-text-secondary text-sm">{localize('com_ui_events_test_description')}</p>
      <div className="space-y-2">
        <span id={`${id}-event`} className="text-sm font-medium">
          {localize('com_ui_events_test_event')}
        </span>
        <Radio
          aria-labelledby={`${id}-event`}
          value={type}
          onChange={(value) => {
            setType(value);
            test.reset();
          }}
          options={subscription.events.map((value) => ({ value, label: labelOf(value) }))}
          wrap
        />
      </div>
      <Button
        type="button"
        disabled={type === '' || test.isLoading}
        onClick={() => test.mutate(type)}
      >
        {localize(test.isLoading ? 'com_ui_events_test_running' : 'com_ui_events_test_run')}
      </Button>
      {test.isError && <Alert variant="error">{localize('com_ui_events_test_error')}</Alert>}
      {result != null && (
        <section data-testid="event-test-result" aria-live="polite" className="space-y-2 text-sm">
          <p className="text-text-secondary text-xs">
            {localize('com_ui_events_test_sample', {
              0: [labelOf(result.sample.type), result.sample.label].filter(Boolean).join(' · '),
            })}
          </p>
          <div className="flex items-center gap-2">
            <Chip tone={result.matched ? 'success' : 'warning'}>
              {localize(
                result.matched ? 'com_ui_events_test_matched' : 'com_ui_events_test_not_matched',
              )}
            </Chip>
          </div>
          {reason != null && <p className="text-text-secondary">{reason}</p>}
          {result.matched && (
            <p className="text-text-secondary">
              {localize(
                result.target === 'new'
                  ? 'com_ui_events_test_target_new'
                  : 'com_ui_events_test_target_following',
              )}
            </p>
          )}
          {result.matched && !result.actorChecked && (
            <p className="text-text-secondary">{localize('com_ui_events_test_actor')}</p>
          )}
          <div>
            <p className="font-medium">{localize('com_ui_events_test_input')}</p>
            <pre
              data-testid="event-test-input"
              className="bg-surface-secondary text-text-primary mt-1 max-h-48 overflow-auto rounded-md p-2 text-xs whitespace-pre-wrap"
            >
              {result.input}
            </pre>
          </div>
        </section>
      )}
    </div>
  );
}

export default function TestDialog({
  subscription,
  open,
  onOpenChange,
  triggerRef,
}: {
  subscription: Subscription;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  triggerRef: MutableRefObject<HTMLButtonElement | null>;
}) {
  const localize = useLocalize();
  return (
    <OGDialog open={open} onOpenChange={onOpenChange} triggerRef={triggerRef}>
      <OGDialogTemplate
        title={localize('com_ui_events_test')}
        className="w-11/12 max-w-lg"
        main={open ? <TestPanel subscription={subscription} /> : null}
      />
    </OGDialog>
  );
}

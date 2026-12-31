import { ErrorCard, Label, OGDialog, OGDialogTemplate } from '@librechat/client';
import type { MutableRefObject } from 'react';
import { retryAction, useQueryFailure } from '~/hooks/useLoadFailure';
import { useEventConnectionUsage } from '~/data-provider/Events';
import { useLocalize } from '~/hooks';

/** Asks before a connection, an install or a source, is removed, saying what stops with it. */
export default function Remove({
  open,
  id,
  name,
  provider,
  onOpenChange,
  onConfirm,
  triggerRef,
}: {
  open: boolean;
  /** The connection's id. */
  id: string;
  /** What the person knows it by: an install's account, or a source's name. */
  name: string;
  /**
   * The provider an install was made at, by name: its app stays installed there. Absent for a
   * webhook source, which nothing outside this deployment holds.
   */
  provider?: string;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void;
  triggerRef: MutableRefObject<HTMLButtonElement | null>;
}) {
  const localize = useLocalize();
  const usage = useEventConnectionUsage(id, open);
  const usageFailure = useQueryFailure(usage, `${id}:${open}`);
  return (
    <OGDialog open={open} onOpenChange={onOpenChange} triggerRef={triggerRef}>
      <OGDialogTemplate
        showCloseButton={false}
        title={localize('com_ui_events_connection_remove')}
        className="w-11/12 max-w-lg"
        main={
          <div className="flex flex-col gap-2 text-start text-sm">
            <Label className="text-sm font-medium">
              {localize('com_ui_events_connection_remove_confirm', { 0: name })}
            </Label>
            {usage.isLoading && !usageFailure && (
              <p role="status" className="text-text-secondary">
                {localize('com_ui_events_connection_usage_loading')}
              </p>
            )}
            {usageFailure && (
              <ErrorCard
                inline
                message={localize('com_ui_events_connection_usage_error')}
                manualRetryFailed={usageFailure.manualRetryFailed}
                action={retryAction(usageFailure, localize('com_ui_retry'))}
              />
            )}
            {usage.data != null && (
              <p data-testid="connection-usage" className="text-text-primary">
                {localize('com_ui_events_connection_usage', {
                  0: usage.data.subscriptions,
                  1: usage.data.watches,
                })}
              </p>
            )}
            {provider != null && (
              <p className="text-text-secondary text-xs">
                {localize('com_ui_events_connection_remove_note', { 0: provider })}
              </p>
            )}
          </div>
        }
        selection={{
          selectHandler: onConfirm,
          selectClasses:
            'bg-surface-destructive text-text-on-status hover:bg-surface-destructive-hover',
          selectText: localize('com_ui_remove'),
        }}
      />
    </OGDialog>
  );
}

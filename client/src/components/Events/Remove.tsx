import { Label, OGDialog, OGDialogTemplate } from '@librechat/client';
import type { AdminConnection } from 'librechat-data-provider';
import type { MutableRefObject } from 'react';
import { useEventConnectionUsage } from '~/data-provider/Events';
import { useLocalize } from '~/hooks';

/** Asks before a connection is removed, saying what stops with it. */
export default function Remove({
  open,
  connection,
  onOpenChange,
  onConfirm,
  triggerRef,
}: {
  open: boolean;
  connection: AdminConnection;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void;
  triggerRef: MutableRefObject<HTMLButtonElement | null>;
}) {
  const localize = useLocalize();
  const usage = useEventConnectionUsage(connection.id, open);
  return (
    <OGDialog open={open} onOpenChange={onOpenChange} triggerRef={triggerRef}>
      <OGDialogTemplate
        showCloseButton={false}
        title={localize('com_ui_events_connection_remove')}
        className="w-11/12 max-w-lg"
        main={
          <div className="flex flex-col gap-2 text-start text-sm">
            <Label className="text-sm font-medium">
              {localize('com_ui_events_connection_remove_confirm', {
                0: connection.account.name,
              })}
            </Label>
            {usage.isLoading && (
              <p role="status" className="text-text-secondary">
                {localize('com_ui_events_connection_usage_loading')}
              </p>
            )}
            {usage.isError && (
              <p role="alert" className="text-text-secondary">
                {localize('com_ui_events_connection_usage_error')}
              </p>
            )}
            {usage.data != null && (
              <p data-testid="connection-usage" className="text-text-primary">
                {localize('com_ui_events_connection_usage', {
                  0: usage.data.subscriptions,
                  1: usage.data.watches,
                })}
              </p>
            )}
            <p className="text-text-secondary text-xs">
              {localize('com_ui_events_connection_remove_note')}
            </p>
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

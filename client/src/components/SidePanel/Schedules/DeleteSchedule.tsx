import { Trans } from 'react-i18next';
import { Label, OGDialog, OGDialogTemplate, useToastContext } from '@librechat/client';
import type { MutableRefObject } from 'react';
import { useDeleteScheduleMutation } from '~/data-provider';
import { useLocalize } from '~/hooks';

/** Asks before a schedule is deleted, from the sidebar card and from the page alike. */
export default function DeleteSchedule({
  open,
  onOpenChange,
  triggerRef,
  scheduleId,
  scheduleName,
  onDeleted,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  triggerRef?: MutableRefObject<HTMLButtonElement | null>;
  scheduleId: string;
  scheduleName: string;
  /** Called once the schedule is gone, for the page to leave itself behind. */
  onDeleted?: () => void;
}) {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const remove = useDeleteScheduleMutation();

  const confirm = () => {
    remove.mutate(scheduleId, {
      onSuccess: () => {
        showToast({ message: localize('com_ui_deleted'), status: 'success' });
        onOpenChange(false);
        onDeleted?.();
      },
      onError: () => {
        showToast({ message: localize('com_ui_error'), status: 'error' });
      },
    });
  };

  return (
    <OGDialog open={open} onOpenChange={onOpenChange} triggerRef={triggerRef}>
      <OGDialogTemplate
        showCloseButton={false}
        title={localize('com_ui_schedule_delete')}
        className="w-11/12 max-w-lg"
        main={
          <Label className="text-start text-sm font-medium">
            <Trans
              i18nKey="com_ui_delete_confirm_strong"
              values={{ title: scheduleName }}
              components={{ strong: <strong /> }}
            />
          </Label>
        }
        selection={{
          selectHandler: confirm,
          selectClasses:
            'bg-surface-destructive text-text-on-status hover:bg-surface-destructive-hover',
          selectText: localize('com_ui_delete'),
        }}
      />
    </OGDialog>
  );
}

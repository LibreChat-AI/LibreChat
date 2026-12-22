import { useEffect, useRef } from 'react';
import { Trans } from 'react-i18next';
import {
  Button,
  Spinner,
  AlertDialog,
  AlertDialogTitle,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogContent,
  AlertDialogDescription,
  useToastContext,
} from '@librechat/client';
import type { RefObject } from 'react';
import { useDeleteScheduleMutation } from '~/data-provider';
import { useLocalize } from '~/hooks';

/** Asks before a schedule is deleted, from the panel, card, and page alike. */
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
  triggerRef?: RefObject<HTMLElement | null>;
  scheduleId: string;
  scheduleName: string;
  /** Called once the schedule is gone, for the host to leave or restore focus. */
  onDeleted?: () => void;
}) {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const remove = useDeleteScheduleMutation();
  const deletedRef = useRef(false);

  useEffect(() => {
    if (open) {
      deletedRef.current = false;
    }
  }, [open]);

  const confirm = () => {
    if (remove.isLoading) {
      return;
    }
    remove.mutate(scheduleId, {
      onSuccess: () => {
        deletedRef.current = true;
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
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (!remove.isLoading) {
          onOpenChange(next);
        }
      }}
    >
      <AlertDialogContent
        className="w-11/12 max-w-md"
        onCloseAutoFocus={(event) => {
          if (!deletedRef.current && triggerRef?.current?.isConnected) {
            event.preventDefault();
            triggerRef.current.focus();
          }
        }}
      >
        <AlertDialogHeader>
          <AlertDialogTitle>{localize('com_ui_schedule_delete')}</AlertDialogTitle>
          <AlertDialogDescription>
            <Trans
              i18nKey="com_ui_delete_confirm_strong"
              values={{ title: scheduleName }}
              components={{ strong: <strong /> }}
            />
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel asChild>
            <Button type="button" variant="outline" disabled={remove.isLoading}>
              {localize('com_ui_cancel')}
            </Button>
          </AlertDialogCancel>
          <AlertDialogAction asChild>
            <Button
              type="button"
              variant="destructive"
              disabled={remove.isLoading}
              aria-busy={remove.isLoading}
              onClick={(event) => {
                event.preventDefault();
                confirm();
              }}
            >
              {remove.isLoading && <Spinner className="size-4" aria-hidden="true" />}
              {localize('com_ui_delete')}
            </Button>
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

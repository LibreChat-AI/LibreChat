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
import type { AutomationKind } from './items';
import { useEventSubscriptionMutations } from '~/data-provider/Events';
import { useDeleteScheduleMutation } from '~/data-provider';
import { useLocalize } from '~/hooks';

interface DeleteDialogProps {
  open: boolean;
  kind: AutomationKind;
  id: string;
  name: string;
  /** Passed so per-agent event subscription queries invalidate alongside the all-agents list. */
  agentId?: string;
  /** Chats follow items under it, which deleting it ends. */
  followed?: boolean;
  triggerRef?: RefObject<HTMLElement | null>;
  onOpenChange: (open: boolean) => void;
  onDeleted?: () => void;
}

/** Destructive confirmation dialog for deleting a schedule or event trigger. */
export default function DeleteDialog({
  open,
  kind,
  id,
  name,
  agentId,
  followed = false,
  triggerRef,
  onOpenChange,
  onDeleted,
}: DeleteDialogProps) {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const deleteSchedule = useDeleteScheduleMutation();
  const { remove: deleteSubscription } = useEventSubscriptionMutations(agentId);
  const pending = deleteSchedule.isLoading || deleteSubscription.isLoading;
  const deletedRef = useRef(false);

  useEffect(() => {
    if (open) {
      deletedRef.current = false;
    }
  }, [open]);

  const confirm = () => {
    if (pending) {
      return;
    }
    const onSuccess = () => {
      deletedRef.current = true;
      showToast({ message: localize('com_ui_deleted'), status: 'success' });
      onOpenChange(false);
    };
    const onError = () => {
      showToast({ message: localize('com_ui_error'), status: 'error' });
    };
    if (kind === 'schedule') {
      deleteSchedule.mutate(id, { onSuccess, onError });
      return;
    }
    deleteSubscription.mutate(id, { onSuccess, onError });
  };

  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (!pending) {
          onOpenChange(next);
        }
      }}
    >
      <AlertDialogContent
        className="w-11/12 max-w-md"
        onCloseAutoFocus={(event) => {
          if (deletedRef.current || !triggerRef?.current?.isConnected) {
            if (onDeleted != null) {
              event.preventDefault();
              onDeleted();
            }
            return;
          }
          event.preventDefault();
          triggerRef.current.focus();
        }}
      >
        <AlertDialogHeader>
          <AlertDialogTitle>
            {localize(kind === 'schedule' ? 'com_ui_schedule_delete' : 'com_ui_events_delete')}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {kind === 'schedule' ? (
              <Trans
                i18nKey="com_ui_delete_confirm_strong"
                values={{ title: name }}
                components={{ strong: <strong /> }}
              />
            ) : (
              localize(
                followed ? 'com_ui_events_followed_delete_confirm' : 'com_ui_events_delete_confirm',
                { 0: name },
              )
            )}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel asChild>
            <Button type="button" variant="outline" disabled={pending}>
              {localize('com_ui_cancel')}
            </Button>
          </AlertDialogCancel>
          <AlertDialogAction asChild>
            <Button
              type="button"
              variant="destructive"
              disabled={pending}
              aria-busy={pending}
              onClick={(event) => {
                // Keep the confirmation open until the server accepts the deletion.
                event.preventDefault();
                confirm();
              }}
            >
              {pending && <Spinner className="size-4" aria-hidden="true" />}
              {localize('com_ui_delete')}
            </Button>
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

import React, { useEffect, useRef, useState } from 'react';
import { useSetAtom, useAtomValue } from 'jotai';
import { useClearConversationsMutation } from 'librechat-data-provider/react-query';
import {
  cn,
  OGDialogTemplate,
  Label,
  Button,
  OGDialog,
  OGDialogTrigger,
  Spinner,
  useToastContext,
} from '@librechat/client';
import { playgroundSession, runPlaygroundAction } from '~/components/Chat/Playground/state';
import { clearAllConversationStorage } from '~/utils';
import { useLocalize, useNewConvo } from '~/hooks';

export const ClearChats = () => {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const run = useSetAtom(runPlaygroundAction);
  const saving = useAtomValue(playgroundSession)?.saving;
  const [open, setOpen] = useState(false);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const mountedRef = useRef(true);
  const restoreFocusRef = useRef(false);
  const { newConversation } = useNewConvo();
  const clearConvosMutation = useClearConversationsMutation();
  const isPending = Boolean(saving) || clearConvosMutation.isLoading;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!open) {
      restoreFocusRef.current = false;
      return;
    }
    if (!isPending && restoreFocusRef.current) {
      restoreFocusRef.current = false;
      confirmRef.current?.focus();
    }
  }, [isPending, open]);

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen && isPending) {
      return;
    }
    setOpen(nextOpen);
  };

  const clearConvos = () => {
    if (isPending) {
      return;
    }
    restoreFocusRef.current = false;
    const deferred = run(() =>
      clearConvosMutation.mutate(
        {},
        {
          onSuccess: () => {
            clearAllConversationStorage();
            newConversation();
            if (mountedRef.current) {
              setOpen(false);
            }
          },
          onError: () => {
            restoreFocusRef.current = true;
            showToast({
              message: localize('com_ui_clear_all_chats_error'),
              status: 'error',
            });
            if (mountedRef.current && confirmRef.current && !confirmRef.current.disabled) {
              restoreFocusRef.current = false;
              confirmRef.current.focus();
            }
          },
        },
      ),
    );
    if (deferred) {
      setOpen(false);
    }
  };

  const deleteLabel = localize('com_ui_delete');

  return (
    <div className="flex items-center justify-between">
      <Label variant="row" id="clear-all-chats-label">
        {localize('com_nav_clear_all_chats')}
      </Label>
      <OGDialog open={open} onOpenChange={handleOpenChange}>
        <OGDialogTrigger asChild>
          <Button
            aria-labelledby="clear-all-chats-label"
            disabled={isPending}
            variant="destructive-soft"
          >
            {deleteLabel}
          </Button>
        </OGDialogTrigger>
        <OGDialogTemplate
          showCloseButton={false}
          title={localize('com_nav_confirm_clear')}
          className="max-w-[28.125rem] grid-cols-1"
          footerClassName="sm:flex-wrap"
          cancelDisabled={isPending}
          onEscapeKeyDown={(event) => {
            if (isPending) {
              event.preventDefault();
            }
          }}
          onInteractOutside={(event) => {
            if (isPending) {
              event.preventDefault();
            }
          }}
          main={
            <Label className="break-words">
              {localize('com_nav_clear_conversation_confirm_message')}
            </Label>
          }
          selection={
            <Button
              ref={confirmRef}
              type="button"
              variant="destructive"
              onClick={clearConvos}
              disabled={isPending}
              aria-busy={isPending || undefined}
              aria-label={deleteLabel}
            >
              <span className="inline-grid place-items-center">
                <span
                  aria-hidden={isPending || undefined}
                  className={cn('col-start-1 row-start-1', isPending && 'opacity-0')}
                >
                  {deleteLabel}
                </span>
                {isPending && <Spinner size={16} className="col-start-1 row-start-1 size-4" />}
              </span>
            </Button>
          }
        />
      </OGDialog>
    </div>
  );
};

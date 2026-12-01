import { useRef, useState } from 'react';
import { Trash2 } from 'lucide-react';
import { useSetAtom } from 'jotai';
import { useQueryClient } from '@tanstack/react-query';
import { Button, TooltipAnchor, useLocalize } from '@librechat/client';
import { QueryKeys } from 'librechat-data-provider';
import type { TMessage, TConversation } from 'librechat-data-provider';
import DeleteDialog, { useDeleteMessage } from '~/components/Chat/Messages/DeleteDialog';
import { playgroundSession } from './state';
import { useLiveAnnouncer } from '~/Providers';

/** Removing needs no confirmation only for a turn inserted in playground that nothing
 *  depends on: no later reply and no sibling branch. Every other removal reconnects a
 *  thread or drops original history, so it goes through the delete confirmation. */
export function removalIsQuiet(message: TMessage, rows?: TMessage[]): boolean {
  return (
    message.playgroundOrigin === true &&
    rows != null &&
    !rows.some(
      (row) =>
        row.messageId !== message.messageId &&
        (row.parentMessageId === message.messageId ||
          row.parentMessageId === message.parentMessageId),
    )
  );
}

export default function Remove({
  message,
  conversation,
  disabled,
}: {
  message: TMessage;
  conversation: TConversation;
  disabled: boolean;
}) {
  const localize = useLocalize();
  const client = useQueryClient();
  const setSession = useSetAtom(playgroundSession);
  const { announcePolite } = useLiveAnnouncer();
  const trigger = useRef<HTMLButtonElement>(null);
  const [confirm, setConfirm] = useState(false);
  const conversationId = conversation.conversationId;
  const callbacks = {
    onSuccess: () => {
      announcePolite({ message: localize('com_ui_playground_removed'), isStatus: true });
      const rows = client.getQueryData<TMessage[]>([QueryKeys.messages, conversationId]) ?? [];
      const neighbour =
        rows.find((row) => row.messageId === message.parentMessageId) ??
        rows.find((row) => row.parentMessageId === message.parentMessageId);
      if (!neighbour) return;
      const focusId = neighbour.messageId;
      setSession((current) =>
        current?.conversationId === conversationId ? { ...current, focusId } : current,
      );
      // Release a target that never mounted before the next paint.
      requestAnimationFrame(() =>
        requestAnimationFrame(() =>
          setSession((current) =>
            current?.conversationId === conversationId && current.focusId === focusId
              ? { ...current, focusId: undefined }
              : current,
          ),
        ),
      );
    },
  };
  const { remove, isLoading } = useDeleteMessage(conversationId, message.messageId, callbacks);
  return (
    <>
      <TooltipAnchor
        description={localize('com_ui_playground_remove')}
        render={
          <Button
            ref={trigger}
            type="button"
            size="icon-sm"
            variant="ghost"
            disabled={disabled || isLoading}
            aria-label={localize('com_ui_playground_remove')}
            aria-describedby={message.messageId}
            onClick={() => {
              const rows = client.getQueryData<TMessage[]>([QueryKeys.messages, conversationId]);
              if (removalIsQuiet(message, rows)) remove();
              else setConfirm(true);
            }}
          >
            <Trash2 className="size-4" aria-hidden="true" />
          </Button>
        }
      />
      {confirm && (
        <DeleteDialog
          conversation={conversation}
          messageId={message.messageId}
          triggerRef={trigger}
          callbacks={callbacks}
          onClose={() => setConfirm(false)}
        />
      )}
    </>
  );
}

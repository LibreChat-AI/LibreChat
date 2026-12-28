import { useEffect } from 'react';
import { useAtomValue, useStore } from 'jotai';
import type { TMessage } from 'librechat-data-provider';
import { siblingIdxFamily, siblingKey } from '../thread';
import { getReasoningStateKey } from '../composer';
import { heldSendFamily } from '../held';

/**
 * Opens the editor of an earlier message again when a plugin kept back what was written in it, on
 * the branch it belongs to. The editor closed as the message was sent.
 */
export default function useHeldEdit({
  index,
  open,
  getMessages,
  isSubmitting,
  conversationId,
}: {
  index: number;
  open: (messageId: string) => void;
  getMessages: () => TMessage[] | undefined;
  isSubmitting: boolean;
  conversationId?: string | null;
}): void {
  const store = useStore();
  const held = useAtomValue(heldSendFamily(getReasoningStateKey(conversationId, index)));
  const retry = held?.retry;
  useEffect(() => {
    if (retry?.kind !== 'edit' || isSubmitting) {
      return;
    }
    const messages = getMessages() ?? [];
    const target = messages.find(({ messageId }) => messageId === retry.messageId);
    if (target == null) {
      return;
    }
    const siblings = messages.filter(
      ({ parentMessageId }) => parentMessageId === target.parentMessageId,
    );
    store.set(
      siblingIdxFamily(siblingKey(target.parentMessageId)),
      siblings.length - 1 - siblings.indexOf(target),
    );
    open(retry.messageId);
  }, [retry, isSubmitting, getMessages, store, open]);
}

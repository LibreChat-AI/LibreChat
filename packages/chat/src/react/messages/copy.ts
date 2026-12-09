import { useCallback } from 'react';
import type { TMessage } from 'librechat-data-provider';
import type { MessageCopy } from './host';
import { notifyLifecycle, useChatLifecycle } from '../lifecycle';

export function useCopyLifecycle(
  message: TMessage | null | undefined,
  copy: MessageCopy['copyToClipboard'],
): MessageCopy['copyToClipboard'] {
  const onCopy = useChatLifecycle()?.onCopy;
  const conversationId = message?.conversationId;
  const messageId = message?.messageId;
  return useCallback(
    (setCopied) => {
      if (!onCopy || !conversationId) return copy(setCopied);
      const copied = copy(setCopied);
      if (copied === true) notifyLifecycle(onCopy, { conversationId, messageId });
      return copied;
    },
    [copy, onCopy, conversationId, messageId],
  );
}

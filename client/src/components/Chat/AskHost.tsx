import { useContext, useMemo, useRef } from 'react';
import { replaceEqualDeep } from '@tanstack/react-query';
import { collectLiveAskToolCallIds } from '@librechat/chat';
import { AskAnswerHostProvider, useAskAnswerHost } from '@librechat/chat/react';
import type { LiveAskPauses } from '@librechat/chat/react';
import type { TMessage } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import { ChatContext } from '~/Providers/ChatContext';
import { useCachedMessages } from '~/data-provider';

/**
 * Live ask pauses in the open conversation, subscribed by the host.
 */
export function useChatLiveAskPauses(): LiveAskPauses | null {
  const conversationId = useContext(ChatContext)?.conversation?.conversationId;
  const enabled = conversationId != null && conversationId !== 'new';
  const { data } = useCachedMessages(enabled ? conversationId : '', collectLiveAskToolCallIds);
  return data ?? null;
}

/**
 * The chat's ask host: whether drafts are saved, and which ask calls are already interactive.
 * It is around the whole pane, for the panels beside the messages as well.
 */
export default function AskHost({
  saveDrafts,
  children,
}: {
  saveDrafts: boolean;
  children?: ReactNode;
}) {
  const liveAskPauses = useChatLiveAskPauses();
  return (
    <AskAnswerHostProvider saveDrafts={saveDrafts} liveAskPauses={liveAskPauses}>
      {children}
    </AskAnswerHostProvider>
  );
}

const noPauses: LiveAskPauses = { ids: [], hasUnattributed: false };

/**
 * The ask host of the message list: its pauses come from the messages the list draws, not from
 * {@link AskHost}, which reads their cache for itself. The cache tells its readers of a change a
 * moment later, and a reader that redraws in between already has the new messages, so the two can
 * differ and the list would draw a question twice.
 */
export function MessagesAskHost({
  messages,
  children,
}: {
  messages: TMessage[] | null;
  children?: ReactNode;
}) {
  const saveDrafts = useAskAnswerHost();
  /** Kept while its content is the same, so a frame of a reply redraws no progress card. */
  const previous = useRef(noPauses);
  const pauses = useMemo(() => {
    previous.current = replaceEqualDeep(previous.current, collectLiveAskToolCallIds(messages));
    return previous.current;
  }, [messages]);
  return (
    <AskAnswerHostProvider saveDrafts={saveDrafts} liveAskPauses={pauses}>
      {children}
    </AskAnswerHostProvider>
  );
}

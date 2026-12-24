import { useRef, useCallback } from 'react';
import { useToastContext } from '@librechat/client';
import { useQueryClient } from '@tanstack/react-query';
import { useStore, useAtomValue, useSetAtom } from 'jotai';
import { QueryKeys, ForkOptions } from 'librechat-data-provider';
import { MAX_QUOTE_COUNT, composerTextareaId } from '@librechat/chat';
import {
  sideChatAtom,
  SIDE_CHAT_PANE,
  requestSideChat,
  sideChatAvailableAtom,
  pendingQuotesByConvoId,
} from '@librechat/chat/react';
import type { Excerpt } from '@librechat/chat/components';
import type { TMessage } from 'librechat-data-provider';
import { useGetLatestMessage } from '../Messages/useLatestMessage';
import { applyDraftApproval } from '~/utils/draftApproval';
import { isTouchFirst } from '~/components/Chat/welcome';
import { useForkConvoMutation } from '~/data-provider';
import { getResponseStatus } from '~/utils/errors';
import useLocalize from '../useLocalize';

/**
 * The messages on screen that the server has in full, newest first. While an answer is being
 * written it and its question are left out: the server has no copy of the answer yet.
 */
function finishedBranch(
  messages: TMessage[],
  latestId: string | undefined,
  isSubmitting: boolean,
): string[] {
  const byId = new Map(messages.map((message) => [message.messageId, message]));
  const parentOf = (message?: TMessage) => byId.get(message?.parentMessageId ?? '');
  let at = byId.get(latestId ?? '');
  if (isSubmitting) {
    at = at?.isCreatedByUser === true ? at : parentOf(at);
    at = parentOf(at);
  }
  const branch = new Set<string>();
  for (; at && !branch.has(at.messageId); at = parentOf(at)) {
    branch.add(at.messageId);
  }
  return [...branch];
}

type AskBesideOptions = {
  index: number;
  conversationId: string;
  /** Whether a side chat can be made from this conversation at all. */
  enabled: boolean;
  isSubmitting: boolean;
};

/**
 * Asks about a passage in a side chat: a fork of the branch on screen up to its last finished
 * message, opened beside it with the passage as its quote. A side chat opened this way takes the
 * next passage too, unless the chat has gone on since and the passage is from what the fork
 * lacks. Undefined while the page cannot show a side chat.
 */
export default function useAskBeside({
  index,
  conversationId,
  enabled,
  isSubmitting,
}: AskBesideOptions): ((excerpt: Excerpt) => Promise<boolean>) | undefined {
  const store = useStore();
  const localize = useLocalize();
  const queryClient = useQueryClient();
  const { showToast } = useToastContext();
  const setSideChat = useSetAtom(sideChatAtom);
  const available = useAtomValue(sideChatAvailableAtom);
  const { mutateAsync: fork } = useForkConvoMutation();
  const submitting = useRef(isSubmitting);
  submitting.current = isSubmitting;
  const getLatestMessage = useGetLatestMessage(index);
  /** The fork last opened from here, and the messages of this conversation it holds. */
  const opened = useRef<{ id: string; branch: string[] } | null>(null);

  const ask = useCallback(
    async ({ text, messageId }: Excerpt): Promise<boolean> => {
      const messages =
        queryClient.getQueryData<TMessage[]>([QueryKeys.messages, conversationId]) ?? [];
      const branch = finishedBranch(messages, getLatestMessage()?.messageId, submitting.current);

      const last = opened.current;
      const shown = store.get(sideChatAtom)?.conversation.conversationId;
      if (
        last &&
        last.id === shown &&
        (last.branch.includes(messageId) || last.branch[0] === branch[0])
      ) {
        const quotes = store.get(pendingQuotesByConvoId(last.id));
        if (!quotes.includes(text)) {
          if (quotes.length >= MAX_QUOTE_COUNT) {
            showToast({
              message: localize('com_ui_quote_limit', { 0: MAX_QUOTE_COUNT }),
              status: 'warning',
            });
            return false;
          }
          store.set(pendingQuotesByConvoId(last.id), [...quotes, text]);
        }
        if (!isTouchFirst()) {
          document.getElementById(composerTextareaId(SIDE_CHAT_PANE))?.focus();
        }
        return true;
      }

      if (branch.length === 0) {
        showToast({ message: localize('com_ui_side_chat_ask_wait'), status: 'info' });
        return false;
      }
      const request = requestSideChat(store);
      if (request == null) {
        return false;
      }
      try {
        const { conversation } = await fork({
          conversationId,
          messageId: branch[0],
          option: ForkOptions.DIRECT_PATH,
        });
        const id = conversation.conversationId;
        if (!id || !request.wanted()) {
          return false;
        }
        opened.current = { id, branch };
        store.set(pendingQuotesByConvoId(id), [text]);
        setSideChat({ conversation: applyDraftApproval(queryClient, conversation) });
        return true;
      } catch (error) {
        if (request.wanted()) {
          showToast({
            message: localize(
              getResponseStatus(error) === 429
                ? 'com_ui_fork_error_rate_limit'
                : 'com_ui_side_chat_ask_error',
            ),
            status: 'error',
          });
        }
        return false;
      } finally {
        request.settle();
      }
    },
    [conversationId, fork, getLatestMessage, localize, queryClient, setSideChat, showToast, store],
  );

  return enabled && available ? ask : undefined;
}

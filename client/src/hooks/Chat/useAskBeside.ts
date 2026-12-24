import { useRef, useCallback } from 'react';
import { useToastContext } from '@librechat/client';
import { useQueryClient } from '@tanstack/react-query';
import { useStore, useAtomValue, useSetAtom } from 'jotai';
import { QueryKeys, ForkOptions } from 'librechat-data-provider';
import { MAX_QUOTE_COUNT, composerTextareaId } from '@librechat/chat';
import {
  sideChatAtom,
  SIDE_CHAT_PANE,
  sideChatBesideAtom,
  sideChatRequestAtom,
  sideChatAvailableAtom,
  pendingQuotesByConvoId,
} from '@librechat/chat/react';
import type { Excerpt } from '@librechat/chat/components';
import type { TMessage } from 'librechat-data-provider';
import { applyDraftApproval } from '~/utils/draftApproval';
import { isTouchFirst } from '~/components/Chat/welcome';
import { useForkConvoMutation } from '~/data-provider';
import { getResponseStatus } from '~/utils/errors';
import useLocalize from '../useLocalize';

/** The message and everything before it on its branch: what a side chat about it is given. */
function branchTo(messages: TMessage[], messageId: string): Set<string> {
  const byId = new Map(messages.map((message) => [message.messageId, message]));
  const branch = new Set<string>();
  let at = byId.get(messageId);
  while (at && !branch.has(at.messageId)) {
    branch.add(at.messageId);
    at = at.parentMessageId ? byId.get(at.parentMessageId) : undefined;
  }
  return branch;
}

type AskBesideOptions = {
  conversationId: string;
  /** Whether a side chat can be made from this conversation at all. */
  enabled: boolean;
  isSubmitting: boolean;
};

/**
 * Asks about a passage in a side chat: a fork of this conversation up to the passage's message,
 * opened beside it with the passage as its quote. A side chat opened this way that already
 * holds the message takes the next passage too, so asking about a second one makes no other
 * fork. Undefined while the page cannot show a side chat.
 */
export default function useAskBeside({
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
  /** The fork last opened from here, and the messages of this conversation it holds. */
  const opened = useRef<{ id: string; branch: Set<string> } | null>(null);

  const ask = useCallback(
    async ({ text, messageId }: Excerpt): Promise<boolean> => {
      const beside = store.get(sideChatBesideAtom);
      if (beside == null) {
        return false;
      }

      const last = opened.current;
      const shown = store.get(sideChatAtom)?.conversation.conversationId;
      if (last && last.id === shown && last.branch.has(messageId)) {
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

      const messages =
        queryClient.getQueryData<TMessage[]>([QueryKeys.messages, conversationId]) ?? [];
      /** The server has no copy yet of the answer it is still writing. */
      if (submitting.current && messages[messages.length - 1]?.messageId === messageId) {
        showToast({ message: localize('com_ui_side_chat_ask_wait'), status: 'info' });
        return false;
      }

      /** The reader's newest ask: another way of opening a side chat, or leaving, replaces it. */
      const request = {};
      store.set(sideChatRequestAtom, request);
      const wanted = () =>
        store.get(sideChatRequestAtom) === request && store.get(sideChatBesideAtom) === beside;
      try {
        const { conversation } = await fork({
          messageId,
          conversationId,
          option: ForkOptions.DIRECT_PATH,
        });
        const id = conversation.conversationId;
        if (!id || !wanted()) {
          return false;
        }
        opened.current = { id, branch: branchTo(messages, messageId) };
        store.set(pendingQuotesByConvoId(id), [text]);
        setSideChat({ conversation: applyDraftApproval(queryClient, conversation) });
        return true;
      } catch (error) {
        if (wanted()) {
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
        if (store.get(sideChatRequestAtom) === request) {
          store.set(sideChatRequestAtom, null);
        }
      }
    },
    [conversationId, fork, localize, queryClient, setSideChat, showToast, store],
  );

  return enabled && available ? ask : undefined;
}

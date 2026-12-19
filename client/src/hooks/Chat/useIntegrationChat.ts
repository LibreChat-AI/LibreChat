/**
 * Integration chat wiring.
 *
 * `ask` lives in `@librechat/chat` (`useTurns`), which offers no hook to intercept a send. This
 * wraps the pane's chat contract instead, so the `/gmail`, `/sheets` and `/youtube` slash commands
 * reach the integration handlers before an ordinary send.
 */
import { useCallback, useEffect, useMemo, useRef } from 'react';
import { useSetAtom, useStore } from 'jotai';
import { QueryKeys } from 'librechat-data-provider';
import { useQueryClient } from '@tanstack/react-query';
import { revealedQueuedTurnFamily, showStopButtonByIndex } from '@librechat/chat/react';
import type { ChatContract } from '@librechat/chat/react';
import type { TMessage } from 'librechat-data-provider';
import type { MouseEvent } from 'react';
import { handleYouTubeIntegration } from '~/utils/youtubeIntegration';
import { handleSheetsIntegration } from '~/utils/sheetsIntegration';
import { handleGmailIntegration } from '~/utils/gmailIntegration';
import { simulateTextStream } from '~/utils/simulateTextStream';
import useGetSender from '~/hooks/Conversations/useGetSender';
import { useAuthContext } from '~/hooks/AuthContext';
import useLocalize from '~/hooks/useLocalize';

type IntegrationType = 'gmail' | 'sheets' | 'youtube';

const getIntegrationCommand = (text?: string | null): IntegrationType | null => {
  const command = (text ?? '').trim().toLowerCase();
  if (command.startsWith('/gmail')) {
    return 'gmail';
  }
  if (command.startsWith('/sheets')) {
    return 'sheets';
  }
  if (command.startsWith('/youtube')) {
    return 'youtube';
  }
  return null;
};

/** Integration type persisted before it moved onto the conversation document (backward
 *  compatibility). Only gmail and sheets were ever stored this way. */
const getStoredIntegrationType = (conversationId?: string | null): 'gmail' | 'sheets' | null => {
  if (!conversationId || conversationId === 'new') {
    return null;
  }
  try {
    const stored = localStorage.getItem(`integration_type_${conversationId}`);
    return stored === 'gmail' || stored === 'sheets' ? stored : null;
  } catch {
    return null;
  }
};

export default function useIntegrationChat(chat: ChatContract): ChatContract {
  const { token } = useAuthContext();
  const getSender = useGetSender();
  const localize = useLocalize();
  const queryClient = useQueryClient();
  const jotaiStore = useStore();
  const setShowStopButton = useSetAtom(showStopButtonByIndex(chat.index));

  /** Handlers read the newest contract, so the callbacks below stay stable for the context. */
  const chatRef = useRef(chat);
  chatRef.current = chat;

  // Refs to store abort controllers for integration queries
  const gmailAbortControllerRef = useRef<AbortController | null>(null);
  const sheetsAbortControllerRef = useRef<AbortController | null>(null);
  const youtubeAbortControllerRef = useRef<AbortController | null>(null);
  const shouldCancelStreamRef = useRef<boolean>(false);
  const isSSEStreamingRef = useRef<boolean>(false); // Track active SSE streaming
  const prevIsSubmittingRef = useRef<boolean>(chat.isSubmitting);

  // Effect to abort integration queries when submission stops (including Stop click)
  useEffect(() => {
    const wasSubmitting = prevIsSubmittingRef.current;
    prevIsSubmittingRef.current = chat.isSubmitting;

    if (wasSubmitting && !chat.isSubmitting) {
      shouldCancelStreamRef.current = true;
      isSSEStreamingRef.current = false;

      if (gmailAbortControllerRef.current) {
        gmailAbortControllerRef.current.abort();
        gmailAbortControllerRef.current = null;
      }
      if (sheetsAbortControllerRef.current) {
        sheetsAbortControllerRef.current.abort();
        sheetsAbortControllerRef.current = null;
      }
      if (youtubeAbortControllerRef.current) {
        youtubeAbortControllerRef.current.abort();
        youtubeAbortControllerRef.current = null;
      }
    }
  }, [chat.isSubmitting]);

  const { conversation } = chat;
  const conversationId = conversation?.conversationId;

  // Apply integration type from conversation to messages when conversation updates
  useEffect(() => {
    if (!conversationId || conversationId === 'new' || !conversation?.integrationType) {
      return;
    }
    const currentMessages = queryClient.getQueryData<TMessage[]>([
      QueryKeys.messages,
      conversationId,
    ]);
    if (currentMessages && currentMessages.length > 0) {
      const needsUpdate = currentMessages.some(
        (msg) => msg.integrationType !== conversation.integrationType,
      );
      if (needsUpdate) {
        const updatedMessages = currentMessages.map((msg) => ({
          ...msg,
          integrationType: conversation.integrationType,
        }));
        queryClient.setQueryData<TMessage[]>([QueryKeys.messages, conversationId], updatedMessages);
      }
    }
  }, [conversationId, conversation?.integrationType, queryClient]);

  const simulateStream = useCallback(
    async (text: string, baseMsg: TMessage) =>
      simulateTextStream({
        text,
        baseMsg,
        shouldCancelStreamRef,
        getMessages: () => chatRef.current.getMessages(),
        setMessages: (messages) => chatRef.current.setMessages(messages),
      }),
    [],
  );

  const getLatestMessage = useCallback((): TMessage | null => {
    const { latestMessageId, getMessages } = chatRef.current;
    if (!latestMessageId) {
      return null;
    }
    return getMessages()?.find((message) => message.messageId === latestMessageId) ?? null;
  }, []);

  const ask: ChatContract['ask'] = useCallback(
    (props, options) => {
      const current = chatRef.current;
      const command = getIntegrationCommand(props.text);
      const immutableConversation = current.conversation;

      if (command == null) {
        // Restore integration type from conversation object (persisted in MongoDB)
        // Fallback to localStorage for backward compatibility
        const storedType = immutableConversation?.integrationType
          ? null
          : getStoredIntegrationType(immutableConversation?.conversationId);
        if (storedType) {
          console.log('[useIntegrationChat] Integration type:', {
            integrationType: storedType,
            fromConvo: immutableConversation?.integrationType,
            conversationId: immutableConversation?.conversationId,
          });
          current.setConversation((prev) =>
            prev != null && prev.conversationId === immutableConversation?.conversationId
              ? { ...prev, integrationType: storedType }
              : prev,
          );
        }
        return current.ask(props, options);
      }

      if (
        current.isSubmitting ||
        jotaiStore.get(revealedQueuedTurnFamily(immutableConversation?.conversationId ?? '')) !=
          null
      ) {
        return false;
      }

      const text = props.text.trim();
      const shared = {
        text,
        token: token ?? '',
        immutableConversation,
        latestMessage: getLatestMessage(),
        getMessages: () => chatRef.current.getMessages(),
        setMessages: (messages: TMessage[]) => chatRef.current.setMessages(messages),
        getSender,
        setIsSubmitting: (isSubmitting: boolean) => chatRef.current.setIsSubmitting(isSubmitting),
        setShowStopButton,
        shouldCancelStreamRef,
        isSSEStreamingRef,
        simulateStream,
        localize,
      };

      // Gmail slash-command: /gmail
      // Auto-resolves to the user's most recent integration if ID is omitted
      if (command === 'gmail') {
        handleGmailIntegration({ ...shared, gmailAbortControllerRef });
        return;
      }

      // Sheets slash-command: /sheets <optional integrationId> <query>
      // Auto-resolves to the user's most recent integration if ID is omitted
      if (command === 'sheets') {
        handleSheetsIntegration({ ...shared, sheetsAbortControllerRef });
        return;
      }

      // YouTube slash-command: /youtube <optional integrationId> <query>
      // Auto-resolves to the user's most recent integration if ID is omitted
      handleYouTubeIntegration({ ...shared, youtubeAbortControllerRef });
      return;
    },
    [jotaiStore, token, getSender, localize, setShowStopButton, simulateStream, getLatestMessage],
  );

  /** A regenerate of a slash-command turn re-runs its integration; any other regenerate is the
   *  package's. */
  const findIntegrationParent = useCallback(
    (parentMessageId?: string | null): TMessage | undefined => {
      const parent = chatRef.current
        .getMessages()
        ?.find((element) => element.messageId == parentMessageId);
      return parent?.isCreatedByUser === true && getIntegrationCommand(parent.text) != null
        ? parent
        : undefined;
    },
    [],
  );

  const regenerate: ChatContract['regenerate'] = useCallback(
    (target, regenerateOptions) => {
      const parentMessageId =
        target.isCreatedByUser === true ? target.messageId : target.parentMessageId;
      const parent = findIntegrationParent(parentMessageId);
      if (parent) {
        ask({ ...parent }, { isRegenerate: true });
        return;
      }
      chatRef.current.regenerate(target, regenerateOptions);
    },
    [ask, findIntegrationParent],
  );

  const handleRegenerate = useCallback(
    (e: MouseEvent<HTMLButtonElement>) => {
      const parent = findIntegrationParent(getLatestMessage()?.parentMessageId);
      if (parent) {
        e.preventDefault();
        ask({ ...parent }, { isRegenerate: true });
        return;
      }
      chatRef.current.handleRegenerate(e);
    },
    [ask, findIntegrationParent, getLatestMessage],
  );

  const stopGenerating = useCallback(async () => {
    await chatRef.current.stopGenerating();
  }, []);

  const handleStopGenerating = useCallback(
    (e: MouseEvent<HTMLButtonElement>) => {
      e.preventDefault();
      stopGenerating();
    },
    [stopGenerating],
  );

  return useMemo(
    () => ({
      ...chat,
      ask,
      regenerate,
      handleRegenerate,
      stopGenerating,
      handleStopGenerating,
    }),
    [chat, ask, regenerate, handleRegenerate, stopGenerating, handleStopGenerating],
  );
}

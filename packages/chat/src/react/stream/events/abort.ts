import { useCallback } from 'react';
import { useStore } from 'jotai';
import { Constants, QueryKeys } from 'librechat-data-provider';
import type { TMessage, EventSubmission } from 'librechat-data-provider';
import type { PluginRefusal, TResData } from '../../../core';
import type { EventHandlerContext } from './context';
import { resolveErrorTurn, mergeErrorMessages, resolveSettledErrorReadState } from '../../../core';
import { getReasoningStateKey } from '../../composer';
import { holdRefusedTurn } from '../../held';

/** The handlers for a turn that failed or was stopped. */
export type AbortHandlers = {
  errorHandler: (event: { data?: TResData; submission: EventSubmission }) => void;
  /** Takes back a turn a plugin did not let in: the chat is as before, the text where it was. */
  refusedHandler: (event: { refusal: PluginRefusal; submission: EventSubmission }) => void;
};

/** Writes a failed turn and restores its pending composer state, or takes back a refused one. */
export default function useAbortHandlers(ctx: EventHandlerContext): AbortHandlers {
  const store = useStore();
  const {
    services: { conversations, navigation },
    runIndex,
    setCompleted,
    setMessages,
    setIsSubmitting,
    setSubmissionStart,
    getMessages,
    queryClient,
    recoverConversation,
    reconcileFailedCodeDecision,
  } = ctx;
  const errorHandler = useCallback(
    ({ data, submission }: { data?: TResData; submission: EventSubmission }) => {
      setCompleted((prev) => new Set(prev.add(submission.initialResponse.messageId)));
      setSubmissionStart(null);

      const { conversationId, errorResponse, recover } = resolveErrorTurn({
        data,
        submission,
        getMessages,
        isNewConversationRoute: navigation.conversationId === Constants.NEW_CONVO,
      });
      const finalMessages = mergeErrorMessages({ ...submission, errorMessage: errorResponse });
      setMessages(finalMessages);
      queryClient.setQueryData<TMessage[]>([QueryKeys.messages, conversationId], finalMessages);
      const settled = resolveSettledErrorReadState({ data, submission, conversationId });
      if (settled) {
        conversations.commitReply(conversationId, settled);
      }
      if (recover) {
        recoverConversation(conversationId, submission);
      }
      reconcileFailedCodeDecision(submission, conversationId);
      setIsSubmitting(false);
    },
    [
      setCompleted,
      setMessages,
      navigation.conversationId,
      setIsSubmitting,
      setSubmissionStart,
      getMessages,
      queryClient,
      conversations,
      recoverConversation,
      reconcileFailedCodeDecision,
    ],
  );

  const refusedHandler = useCallback(
    ({ refusal, submission }: { refusal: PluginRefusal; submission: EventSubmission }) => {
      setCompleted((prev) => new Set(prev.add(submission.initialResponse.messageId)));
      setSubmissionStart(null);

      const saved = submission.conversation.conversationId;
      const conversationId = saved || Constants.NEW_CONVO;
      const key = getReasoningStateKey(conversationId, runIndex);
      const messages = holdRefusedTurn(store, key, { refusal, submission });
      setMessages(messages);
      queryClient.setQueryData<TMessage[]>([QueryKeys.messages, conversationId], messages);
      if (conversationId !== Constants.NEW_CONVO) {
        reconcileFailedCodeDecision(submission, conversationId);
      }
      setIsSubmitting(false);
    },
    [
      store,
      runIndex,
      setCompleted,
      setMessages,
      queryClient,
      setIsSubmitting,
      setSubmissionStart,
      reconcileFailedCodeDecision,
    ],
  );

  return { errorHandler, refusedHandler };
}

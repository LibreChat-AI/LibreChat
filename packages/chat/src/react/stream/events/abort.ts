import { useCallback } from 'react';
import { Constants, QueryKeys } from 'librechat-data-provider';
import type { TMessage, EventSubmission } from 'librechat-data-provider';
import type { EventHandlerContext } from './context';
import type { TResData } from '../../../core';
import { resolveErrorTurn, mergeErrorMessages, resolveSettledErrorReadState } from '../../../core';

/** The handlers for a turn that failed or was stopped. */
export type AbortHandlers = {
  errorHandler: (event: { data?: TResData; submission: EventSubmission }) => void;
};

/** Writes a failed turn and restores its pending composer state. */
export default function useAbortHandlers(ctx: EventHandlerContext): AbortHandlers {
  const {
    services: { conversations, navigation },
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

  return { errorHandler };
}

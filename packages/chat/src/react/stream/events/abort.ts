import { useCallback } from 'react';
import { useStore } from 'jotai';
import { Constants, QueryKeys } from 'librechat-data-provider';
import type { TMessage, EventSubmission } from 'librechat-data-provider';
import type { HeldReason, TResData } from '../../../core';
import type { EventHandlerContext } from './context';
import {
  undoRefusedTurn,
  resolveErrorTurn,
  mergeErrorMessages,
  resolveSettledErrorReadState,
} from '../../../core';
import { holdRefusedTurn, parkInterruptedDraft } from '../../held';
import { detachedRunByConvoId } from '../../steer/queue';
import { getReasoningStateKey } from '../../composer';

export type RefusedEvent = HeldReason & {
  submission: EventSubmission;
  interrupted?: boolean;
  skipDraft?: boolean;
};

/** The handlers for a turn that failed or was stopped. */
export type AbortHandlers = {
  errorHandler: (event: { data?: TResData; submission: EventSubmission }) => void;
  /** Takes back a turn a plugin did not let in: the chat is as before, the text where it was. */
  refusedHandler: (event: RefusedEvent) => void;
};

/** Writes a failed turn and restores its pending composer state, or takes back a refused one. */
export default function useAbortHandlers(ctx: EventHandlerContext): AbortHandlers {
  const store = useStore();
  const {
    services: { conversations, drafts, navigation },
    runIndex,
    isAddedRequest,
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
    ({ submission, interrupted, skipDraft, ...reason }: RefusedEvent) => {
      const saved = submission.conversation.conversationId;
      const conversationId = saved || Constants.NEW_CONVO;
      const key = getReasoningStateKey(conversationId, runIndex);
      const persist = isAddedRequest
        ? undefined
        : (draft: Parameters<NonNullable<typeof drafts.returnDraft>>[2]) =>
            drafts.returnDraft?.(conversationId, runIndex, draft, {
              isTemporary: submission.isTemporary === true,
            });
      if (interrupted) {
        const { userMessage, initialResponse } = submission;
        // A refetch or a newer send may already have changed the chat since we left.
        queryClient.setQueryData<TMessage[]>([QueryKeys.messages, conversationId], (current) =>
          current?.filter(
            (m) =>
              m.messageId !== userMessage.messageId && m.messageId !== initialResponse.messageId,
          ),
        );
        if (conversationId !== Constants.NEW_CONVO) {
          const detached = detachedRunByConvoId(conversationId);
          if (store.get(detached)?.userMessageId === userMessage.messageId) {
            store.set(detached, null);
          }
        }
        if (skipDraft) {
          const { draft } = undoRefusedTurn(submission);
          if (draft != null) {
            const row = parkInterruptedDraft(store, conversationId, draft, {
              id: userMessage.messageId,
              refusal: reason.refusal,
              requestId: submission.clientRequestId,
            });
            if (row != null && !isAddedRequest) {
              drafts.parkDraft?.(conversationId, runIndex, row, {
                isTemporary: submission.isTemporary === true,
              });
            }
          }
          return;
        }
        holdRefusedTurn(store, key, { ...reason, submission, persist, interrupted });
        return;
      }
      setCompleted((prev) => new Set(prev.add(submission.initialResponse.messageId)));
      setSubmissionStart(null);
      const messages = holdRefusedTurn(store, key, { ...reason, submission, persist });
      setMessages(messages);
      queryClient.setQueryData<TMessage[]>([QueryKeys.messages, conversationId], messages);
      if (conversationId !== Constants.NEW_CONVO) {
        reconcileFailedCodeDecision(submission, conversationId);
      }
      setIsSubmitting(false);
    },
    [
      store,
      drafts,
      runIndex,
      isAddedRequest,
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

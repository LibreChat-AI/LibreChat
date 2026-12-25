import { useMemo, useCallback } from 'react';
import { v4 } from 'uuid';
import { useStore, useSetAtom } from 'jotai';
import { Constants } from 'librechat-data-provider';
import { isStoppedRun, resolveDetachedRunEnd, clearMatchingDrainAfterAbort } from '@librechat/chat';
import {
  abortScrollFamily,
  detachFirstQueue,
  settleFirstQueue,
  requestDetachedResume,
  showStopButtonByIndex,
  submissionByIndex,
  runEndByIndex,
  settleDetachedRun,
  isDetachedRunManual,
  clearSupersededRunMarkers,
  detachedRunByConvoId,
  drainAfterAbortByIndex,
  stopRequestedByConvoId,
  pendingApprovalActionFamily,
} from '@librechat/chat/react';
import type { ResumableRun, ResumablePane, ResumableQueue, RunEnd } from '@librechat/chat';
import type { EventHandlerParams } from '@librechat/chat/react';
import { clearComposerDrafts, resolveRunEndTarget } from '~/utils';
import { activeRunFamily } from './atoms';

const basePathname = () => {
  if (typeof document === 'undefined') {
    return '';
  }
  const href = document.querySelector('base')?.getAttribute('href');
  if (!href) {
    return '';
  }
  try {
    return new URL(href, window.location.origin).pathname.replace(/\/+$/, '');
  } catch {
    return '';
  }
};

export const replaceNewConversationUrl = (conversationId: string) => {
  const base = basePathname();
  if (window.location.pathname !== `${base}/c/${Constants.NEW_CONVO}`) {
    return;
  }

  window.history.replaceState(
    window.history.state,
    '',
    `${base}/c/${conversationId}${window.location.search}`,
  );
};

/**
 * The pane's controls and run bookkeeping as a resumable run drives them, and the run markers
 * the queue drain reads for a conversation the pane may leave mid-run.
 */
export default function useResumablePane({
  run,
  runIndex,
  isAddedRequest,
  setStreamId,
  refreshBalance,
  setIsSubmitting,
  setConversation,
  newConversation,
  setGenerationEpoch,
}: Pick<EventHandlerParams, 'setIsSubmitting' | 'setConversation' | 'newConversation'> & {
  run: ResumableRun;
  runIndex: number;
  isAddedRequest: boolean;
  setStreamId: (streamId: string | null) => void;
  refreshBalance: () => void;
  setGenerationEpoch: ResumablePane['setGenerationEpoch'];
}): { pane: ResumablePane; queue: ResumableQueue } {
  const jotaiStore = useStore();
  const setActiveRunId = useSetAtom(activeRunFamily(runIndex));
  const setAbortScroll = useSetAtom(abortScrollFamily(runIndex));
  const setSubmission = useSetAtom(submissionByIndex(runIndex));
  const setShowStopButton = useSetAtom(showStopButtonByIndex(runIndex));

  const publishRunEnd = useSetAtom(runEndByIndex(runIndex));
  const setRunEnd = useCallback(
    (end: RunEnd, options?: { retainDetached?: boolean }) => {
      run.runEndPublished = true;
      /** The run's end reached the drain here, so a marker this pane left for the same run is
       *  settled and must not be resolved a second time on a later visit. A provisional end that
       *  cannot drain the queue keeps the marker, so a later read of history can still settle it. */
      if (options?.retainDetached !== true) {
        settleDetachedRun(jotaiStore, end);
      }
      publishRunEnd(end);
    },
    [jotaiStore, publishRunEnd, run],
  );
  const setDrainAfterAbort = useSetAtom(drainAfterAbortByIndex(runIndex));
  const clearDrainAfterAbort = useCallback(
    (conversationId: string, generationCreatedAt?: number) => {
      if (generationCreatedAt == null) {
        return;
      }
      /**
       * Reconciliation often crosses async query boundaries. By the time an old generation
       * settles, this pane may have armed "interrupt & send" for a new conversation or
       * generation. A functional setter applies against the latest value, so only the exact
       * intent owned by this terminal path is consumed.
       */
      setDrainAfterAbort((armed) =>
        clearMatchingDrainAfterAbort(armed, conversationId, generationCreatedAt),
      );
    },
    [setDrainAfterAbort],
  );

  const pane = useMemo<ResumablePane>(
    () => ({
      setIsSubmitting,
      setShowStopButton,
      setSubmission,
      setStreamId,
      setGenerationEpoch,
      setPendingAction: (conversationId, action) =>
        jotaiStore.set(pendingApprovalActionFamily(conversationId), action),
      clearComposerDrafts: (conversationId, options) =>
        clearComposerDrafts(runIndex, conversationId, options),
      publishRunEnd: setRunEnd,
      setAbortScroll,
      setConversation,
      ownsSubmission: (submission) => jotaiStore.get(submissionByIndex(runIndex)) === submission,
      startNewConversation: newConversation
        ? () => newConversation({ template: { conversationId: String(Constants.NEW_CONVO) } })
        : undefined,
      replaceNewConversationUrl,
      renewActiveRun: () => setActiveRunId(v4()),
      runEndTarget: resolveRunEndTarget,
      clearDrainAfterAbort,
      refreshBalance,
      updateConversation: isAddedRequest ? undefined : setConversation,
      resolveDetachedEnd: (conversationId, messages, terminal) => {
        const detachedRun = jotaiStore.get(detachedRunByConvoId(conversationId));
        const resolvable =
          detachedRun != null && !isDetachedRunManual(jotaiStore.get, conversationId, detachedRun);
        return {
          resolvable,
          end:
            resolvable && (messages != null || terminal != null)
              ? resolveDetachedRunEnd(conversationId, detachedRun, messages, terminal)
              : null,
        };
      },
    }),
    [
      jotaiStore,
      runIndex,
      isAddedRequest,
      setStreamId,
      refreshBalance,
      setIsSubmitting,
      setConversation,
      newConversation,
      setActiveRunId,
      setAbortScroll,
      setSubmission,
      setShowStopButton,
      setGenerationEpoch,
      setRunEnd,
      clearDrainAfterAbort,
    ],
  );
  const queue = useMemo<ResumableQueue>(
    () => ({
      clearSupersededMarkers: (conversationId, isSameGeneration) =>
        clearSupersededRunMarkers(jotaiStore, conversationId, isSameGeneration),
      detachFirstQueue: (submission, conversationId) =>
        detachFirstQueue(
          jotaiStore,
          submission.clientRequestId ?? submission.userMessage.messageId,
          conversationId,
        ),
      settleFirstQueue: (submission, conversationId, generationCreatedAt, responseMessageId) => {
        const request = submission.clientRequestId ?? submission.userMessage.messageId;
        /* The reply's id, not the user message's: a repeated regenerate leaves only the reply. */
        const replyId = submission.initialResponse?.messageId;
        if (settleFirstQueue(jotaiStore, request, conversationId, replyId) && conversationId) {
          jotaiStore.set(detachedRunByConvoId(conversationId), {
            generationCreatedAt,
            clientRequestId: submission.clientRequestId,
            userMessageId: submission.userMessage.messageId,
            confirmedResponseMessageId: responseMessageId,
          });
          requestDetachedResume(jotaiStore, conversationId);
        }
      },
      isStopped: (conversationId, generationCreatedAt) =>
        isStoppedRun(jotaiStore.get(stopRequestedByConvoId(conversationId)), generationCreatedAt),
      rememberDetachedRun: (conversationId, detachedRun) =>
        jotaiStore.set(detachedRunByConvoId(conversationId), detachedRun),
    }),
    [jotaiStore],
  );
  return { pane, queue };
}

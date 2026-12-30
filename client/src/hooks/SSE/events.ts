import { useMemo, useState, useCallback } from 'react';
import { useSetAtom, useStore } from 'jotai';
import { useQueryClient } from '@tanstack/react-query';
import { Constants, ErrorTypes, QueryKeys, dataService } from 'librechat-data-provider';
import {
  filesFamily,
  useUsageHandler,
  toResumableUsage,
  useEventHandlers,
  detachedRunByConvoId,
  showStopButtonByIndex,
} from '@librechat/chat/react';
import {
  isStartRefusal,
  isDraftSubmission,
  classifyErrorText,
  readPluginRefusal,
  isInitialNewConversation,
  getStreamStartFailureText,
} from '@librechat/chat';
import type { EventSubmission, TMessage, TSubmission } from 'librechat-data-provider';
import type { ResumableRun, ResumableEvents, ResumableUsage } from '@librechat/chat';
import type { EventHandlerParams } from '@librechat/chat/react';
import type { QueryClient } from '@tanstack/react-query';
import type { TResData, TFinalResData } from '~/common';
import {
  getDraft,
  getFilesDraft,
  getActiveComposerDraftId,
  getConversationDraftId,
  getComposerContextDraft,
  mayClearComposerDrafts,
} from '~/utils/drafts';
import { hasStagedComposerContext } from '~/hooks/Input/useComposerRestore';
import { markStreamStartFailedMetadata } from '~/utils';
import { staleEventRuns } from '~/data-provider/Events';
import { reopenTermsOnRefusal } from '~/utils/terms';
import { isNotFoundError } from '~/utils/errors';
import useLocalize from '~/hooks/useLocalize';

function occupied(id: string): boolean {
  const files = getFilesDraft(id);
  return (
    !mayClearComposerDrafts(id) ||
    !!getDraft(id) ||
    files.fileIds.length > 0 ||
    Object.keys(files.pendingPastes).length > 0 ||
    getComposerContextDraft(id) != null
  );
}

/** The codes a send fails with when its agent is refused or no longer exists. */
const agentRefusals = new Set<string>([ErrorTypes.AGENT_ACCESS, ErrorTypes.AGENT_NOT_FOUND]);

/**
 * A send refused for its agent, or sent to an agent that no longer exists, proves the agent details
 * the composer holds stale. Refetching them lets the composer say why and hold the next send,
 * instead of offering it again. `text` is the failed turn's error text, read as its card reads it:
 * a refusal before the stream starts and a run that fails once started name the code alike.
 */
const refetchRefusedAgents = (
  queryClient: QueryClient,
  { conversation, addedConvo }: Pick<TSubmission, 'conversation' | 'addedConvo'>,
  text: unknown,
) => {
  if (typeof text !== 'string') {
    return;
  }
  const read = classifyErrorText(text);
  const code = read.kind === 'payload' ? read.code : undefined;
  if (code == null || !agentRefusals.has(code)) {
    return;
  }
  for (const id of [conversation?.agent_id, addedConvo?.agent_id]) {
    if (id) {
      void queryClient.invalidateQueries([QueryKeys.agent, id]);
    }
  }
};

/** The server's refusal of a send whose project is gone or no longer open to the sender. */
const projectRefusal = 'Conversation context unavailable';

/**
 * A send refused for its project proves the project the pane holds stale. Refetching it lets the
 * route drop the scope, so the next send is not refused the same way. Returns whether it was.
 */
const refetchRefusedProject = (
  queryClient: QueryClient,
  { conversation }: Pick<TSubmission, 'conversation'>,
  errorData: unknown,
): boolean => {
  const projectId = conversation?.chatProjectId;
  if (!projectId || (errorData as { error?: unknown } | undefined)?.error !== projectRefusal) {
    return false;
  }
  /* A missing project stays missing, so only other failures are worth asking again. */
  queryClient
    .fetchQuery([QueryKeys.project, projectId], () => dataService.getProjectById(projectId), {
      staleTime: 0,
      retry: (failures, error) => !isNotFoundError(error) && failures < 3,
    })
    .catch(() => undefined);
  void queryClient.invalidateQueries([QueryKeys.projects]);
  return true;
};

const getStreamStartFailureData = (
  errorData?: unknown,
  refusalText?: string,
  /** Files are not why a project refusal happened, so the card offers nothing about them. */
  projectRefused?: boolean,
): TResData =>
  ({
    text: refusalText ?? getStreamStartFailureText(errorData),
    metadata: markStreamStartFailedMetadata(projectRefused ? { projectRefused } : undefined),
  }) as unknown as TResData;

/**
 * The handlers that render a resumable stream into the pane (step, final, created, content,
 * title and attachment events, the error cards) and the usage tracking it feeds.
 */
export default function useResumableEvents({
  run,
  runIndex,
  isAddedRequest,
  chatHelpers,
}: {
  run: ResumableRun;
  runIndex: number;
  isAddedRequest: boolean;
  chatHelpers: Pick<
    EventHandlerParams,
    'setMessages' | 'getMessages' | 'setConversation' | 'setIsSubmitting' | 'newConversation'
  >;
}): { events: ResumableEvents; usage: ResumableUsage } {
  const localize = useLocalize();
  const queryClient = useQueryClient();
  const store = useStore();
  const [_completed, setCompleted] = useState(new Set());
  const setShowStopButton = useSetAtom(showStopButtonByIndex(runIndex));
  const { setMessages, getMessages, setConversation, setIsSubmitting, newConversation } =
    chatHelpers;

  const {
    stepHandler: rawStepHandler,
    finalHandler,
    errorHandler,
    refusedHandler,
    clearStepMaps,
    messageHandler,
    createdHandler,
    titleHandler,
    syncStepMessage,
    prunePtcTraces,
    attachmentHandler,
    flushPendingDeltas,
  } = useEventHandlers({
    setMessages,
    getMessages,
    setCompleted,
    isAddedRequest,
    runIndex,
    setConversation,
    setIsSubmitting,
    newConversation,
    setShowStopButton,
  });

  /**
   * Run steps and activity labels must resolve indices in ONE space, and the
   * resume SYNC boundary that invalidates the edit prefix is owned here, so
   * this transport stamps its cleared state onto every dispatched
   * submission. `useStepHandler` reads the flag (alongside the captured
   * `editPrefixLength`) instead of measuring the live
   * `initialResponse.content`, which SYNC replaces with the server's
   * completion-local snapshot.
   *
   * Only allocates once the prefix is actually cleared; before that, and on
   * the non-resumable transport, the submission passes through untouched.
   */
  const stepHandler = useCallback(
    (...[event, submission]: Parameters<typeof rawStepHandler>) => {
      const eventSubmission = run.editPrefixCleared
        ? ({ ...submission, editPrefixCleared: true } as EventSubmission)
        : submission;
      rawStepHandler(event, eventSubmission);
      if (eventSubmission.editPrefixFirstPartFolded === true) {
        run.editPrefixFirstPartFolded = true;
      }
    },
    [rawStepHandler, run],
  );

  const usageHandlers = useUsageHandler();
  const { resetLive } = usageHandlers;

  const events = useMemo<ResumableEvents>(
    () => ({
      stepHandler,
      showStartFailure: (failedSubmission, errorData, reason, startError, startOptions) => {
        const interrupted = startOptions?.interrupted === true;
        const isCompact = failedSubmission.compact === true;
        const isQueued = !isAddedRequest && failedSubmission.queuedMessageOrigin != null;
        const composer = !isAddedRequest && isDraftSubmission(failedSubmission);
        const canHold =
          !isAddedRequest &&
          !isCompact &&
          failedSubmission.isContinued !== true &&
          failedSubmission.queuedMessageOrigin == null;
        const submission = failedSubmission as EventSubmission;
        const newChat = isInitialNewConversation(failedSubmission);
        const conversationId = submission.conversation.conversationId;
        const refused = isStartRefusal(startError, errorData, {
          isNewConversation: newChat,
          hadNetworkRetry: startOptions?.hadNetworkRetry,
        });
        if (
          (interrupted ? composer || isQueued : canHold || isQueued) &&
          !refused &&
          reason !== 'recovery_held'
        ) {
          // A lost acknowledgement can hide a saved turn. Refresh its owner, but never
          // interpret a missing row (the write could still be pending) as a refusal.
          void queryClient.invalidateQueries({
            queryKey: newChat ? [QueryKeys.allConversations] : [QueryKeys.messages, conversationId],
            // Leave a visible failure card in place until the chat is reopened.
            refetchType: interrupted || newChat ? 'all' : 'none',
          });
        }
        const refusal = readPluginRefusal(errorData);
        const pluginRefusal =
          refusal != null && !startOptions?.hadNetworkRetry && !isCompact ? refusal : null;
        let text: string | undefined;
        let projectRefused = false;
        let failureText: string | undefined;
        if (pluginRefusal == null) {
          if (reason === 'recovery_held') {
            text = localize('com_ui_steer_recovery_held');
          } else if (reopenTermsOnRefusal(queryClient, errorData)) {
            text = localize('com_error_terms_not_accepted');
          } else if (refetchRefusedProject(queryClient, failedSubmission, errorData)) {
            text = localize('com_ui_project_not_found');
            projectRefused = true;
          }
          failureText = getStreamStartFailureText(errorData);
          refetchRefusedAgents(queryClient, failedSubmission, failureText);
        }
        if (interrupted) {
          if (isQueued) {
            if (refused && reason !== 'recovery_held') {
              const target = conversationId || Constants.NEW_CONVO;
              queryClient.setQueryData<TMessage[]>([QueryKeys.messages, target], (current) =>
                current?.filter(
                  (m) =>
                    m.messageId !== submission.userMessage.messageId &&
                    m.messageId !== submission.initialResponse.messageId,
                ),
              );
              if (target !== Constants.NEW_CONVO) {
                const detached = detachedRunByConvoId(target);
                if (store.get(detached)?.userMessageId === submission.userMessage.messageId) {
                  store.set(detached, null);
                }
              }
            }
            return;
          }
          if (!refused || !composer || reason === 'recovery_held') return;
          const target = conversationId || Constants.NEW_CONVO;
          const id = getConversationDraftId(runIndex, conversationId);
          const active = getActiveComposerDraftId(runIndex, target);
          const skipDraft =
            occupied(id) ||
            (active != null && active !== id && occupied(active)) ||
            hasStagedComposerContext(store, target, runIndex) ||
            (active != null && store.get(filesFamily(runIndex)).size > 0);
          refusedHandler({
            submission,
            interrupted: true,
            skipDraft,
            ...(pluginRefusal != null
              ? { refusal: pluginRefusal }
              : { error: text ?? failureText!, plain: text != null }),
          });
          return;
        }
        if (pluginRefusal != null) {
          refusedHandler({ refusal: pluginRefusal, submission });
          return;
        }
        if (reason !== 'recovery_held' && canHold && refused) {
          refusedHandler({ error: text ?? failureText!, plain: text != null, submission });
          return;
        }
        errorHandler({
          data: getStreamStartFailureData(errorData, text, projectRefused),
          submission,
        });
      },
      finalHandler: (data, finalSubmission) => {
        finalHandler(data as TFinalResData, finalSubmission);
        // A turn this pane streamed may have been an event's run: its card reads the end too.
        staleEventRuns(queryClient);
      },
      createdHandler,
      attachmentHandler,
      titleHandler,
      messageHandler,
      prunePtcTraces,
      syncStepMessage,
      clearStepMaps,
      flushPendingDeltas,
      resetLive,
      showError: (text, errorSubmission, conversation) => {
        refetchRefusedAgents(queryClient, errorSubmission, text);
        errorHandler({
          data: { text, conversation } as unknown as Parameters<typeof errorHandler>[0]['data'],
          submission: errorSubmission as EventSubmission,
        });
      },
    }),
    [
      store,
      runIndex,
      localize,
      queryClient,
      isAddedRequest,
      stepHandler,
      finalHandler,
      errorHandler,
      refusedHandler,
      createdHandler,
      attachmentHandler,
      titleHandler,
      messageHandler,
      prunePtcTraces,
      syncStepMessage,
      clearStepMaps,
      flushPendingDeltas,
      resetLive,
    ],
  );

  const usage = useMemo<ResumableUsage>(() => toResumableUsage(usageHandlers), [usageHandlers]);

  return { events, usage };
}

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { v4 } from 'uuid';
import { useStore, useSetAtom, useAtomValue } from 'jotai';
import { Constants, isRetiredEndpoint, isForcedTemporaryRetention } from 'librechat-data-provider';
import type { TMessage, Agents } from 'librechat-data-provider';
import type { MissedRun } from './finished';
import {
  isOlderStatus,
  hasSubmissionUserMessage,
  hasConcreteConversationId,
  getGenerationProtocolVersion,
  supportsGenerationProtocolV2,
  buildMinimalResumeSubmission,
  resumeStateMatchesSubmission,
  pruneConfirmedQueuedMessages,
  getResumeBranchTargetMessageId,
  buildSubmissionFromResumeState,
  getBranchSiblingIndexesForTarget,
} from '../../../core';
import {
  useSubmission,
  useIsSubmitting,
  submissionByIndex,
  isSubmittingFamily,
} from '../../submission';
import { useResumeAnnouncements, ACTIVE_JOB_REARM_INTERVAL_MS } from './announcements';
import { attachRunApprovalAtom, pendingApprovalActionFamily } from '../../approval';
import { detachedRunByConvoId, queuedMessagesByConvoId } from '../../steer/queue';
import { showStopButtonByIndex, submissionStartFamily } from '../../generation';
import { hasDrawn, isReplyOutdated, settleFinishedRun } from './finished';
import { activeGenerationCreatedAtByConvoId } from '../../steer/atoms';
import { siblingIdxFamily, siblingKey } from '../../thread';
import { useOwedSuccessor } from './successor';
import { useChatHost } from '../../chat/host';
import { useSteerState } from '../steer';
import { useStreamHost } from '../host';

/**
 * Hook to resume streaming if navigating to a conversation with active generation.
 * Checks stream status via React Query and sets submission if active job found.
 *
 * This hook:
 * 1. Uses useStreamStatus to check for active jobs on navigation
 * 2. If active job found, builds a submission with streamId and sets it
 * 3. useResumableSSE picks up the submission and subscribes to the stream
 *
 * @param messagesLoaded - Whether the messages query has finished loading (prevents race condition)
 */
export function useResumeOnLoad(
  routeConversationId: string | undefined,
  getMessages: () => TMessage[] | undefined,
  runIndex = 0,
  messagesLoaded = true,
): boolean {
  const jotaiStore = useStore();
  const cache = useChatHost().useMessageCache();
  const setSubmission = useSetAtom(submissionByIndex(runIndex));
  const setSubmissionStart = useSetAtom(submissionStartFamily(runIndex));
  const currentSubmission = useSubmission(runIndex);
  const isSubmitting = useIsSubmitting(runIndex);
  const streamHost = useStreamHost();
  const {
    configLoaded,
    retentionMode,
    conversation: currentConversation,
  } = streamHost.useResumeSettings(runIndex);
  const paneConversationId = currentConversation?.conversationId;
  const concretePaneConversationId =
    paneConversationId != null && hasConcreteConversationId(paneConversationId)
      ? paneConversationId
      : undefined;
  const newConvoGenerationCreatedAt = useAtomValue(
    activeGenerationCreatedAtByConvoId(Constants.NEW_CONVO),
  );
  const paneGenerationCreatedAt = useAtomValue(
    activeGenerationCreatedAtByConvoId(concretePaneConversationId ?? ''),
  );
  /**
   * A new chat updates the address bar via `history.replaceState` while the router stays on
   * `/c/new` until `finalHandler` navigates. If the first turn hands off to a replacement
   * generation before `finalHandler` runs, both `NEW_CONVO` and the adopted pane conversation
   * carry the replacement's epoch while `isSubmitting` stays true; resolve to that concrete id
   * so resume-on-load can attach the replacement instead of skipping the new-chat route.
   */
  const conversationId =
    routeConversationId === Constants.NEW_CONVO &&
    isSubmitting &&
    concretePaneConversationId != null &&
    newConvoGenerationCreatedAt != null &&
    paneGenerationCreatedAt === newConvoGenerationCreatedAt
      ? concretePaneConversationId
      : routeConversationId;
  const attachedGenerationCreatedAt = useAtomValue(
    activeGenerationCreatedAtByConvoId(conversationId ?? ''),
  );
  const endpoint = currentConversation?.endpoint;
  const endpointType = currentConversation?.endpointType;
  const resumableEnabled = !isRetiredEndpoint(endpoint) && !isRetiredEndpoint(endpointType);
  const startupConfigSettled = configLoaded;
  const isRetentionForced = isForcedTemporaryRetention(retentionMode);
  // Track conversations we've already processed (either resumed or skipped)
  const processedConvoRef = useRef<string | null>(null);
  /**
   * When this pane last answered an active-job announcement, per conversation.
   * A job stays listed for its whole lifetime, so the announcement cannot be
   * consumed once and latched: two external runs back to back leave the list
   * reading `[conversationId]` continuously, and a latch keyed on observing it
   * empty would never release. Rate-limit to the list's own heartbeat instead —
   * repeatable, and still one status read per interval at worst.
   */
  const answeredActiveJobRef = useRef<{ conversationId: string; at: number } | null>(null);
  /**
   * Bumped when an announcement is answered. Clearing `processedConvoRef` alone
   * cannot restart the check below: a ref mutation neither schedules a render
   * nor re-runs an effect, so the arm has to be a value the effect depends on.
   */
  const [externalRunArm, setExternalRunArm] = useState(0);
  /** `generationHandoff` lives in the React Query snapshot until a later
   * status refetch. Remember the exact epoch already consumed so clearing the
   * replacement submission on FINAL cannot re-install that stale snapshot and
   * enter a resume→404→resume loop. A genuinely newer handoff has a different
   * createdAt key and remains eligible. */
  const consumedHandoffGenerationRef = useRef<string | null>(null);
  /** The history read each conversation's last missed run caused. */
  const drawnRef = useRef<Map<string, MissedRun>>(new Map());
  /**
   * The conversation whose status is being asked for an expected run alone. Such an arm leaves
   * the history as it is, so a run it finds has to read the history before it is attached to.
   */
  const unannouncedRef = useRef<string | null>(null);
  /** The history read asked for before attaching to a run nothing announced. */
  const precededRef = useRef<{ run: string; askedAt: number; arm: number } | null>(null);
  /** The run whose question answers a message the history lacked, once that was read again. */
  const gapRef = useRef<string | null>(null);
  const gapTimerRef = useRef<ReturnType<typeof setTimeout>>();
  /** The run whose history read took longer than a heartbeat: it is attached to without it. */
  const [overdueGap, setOverdueGap] = useState<string | null>(null);
  useEffect(() => () => clearTimeout(gapTimerRef.current), []);
  /** The run whose history read for the rest of its answer is under way. */
  const restRef = useRef<string | null>(null);
  /** The run whose first such read is over, or took longer than a heartbeat. */
  const [restSettled, setRestSettled] = useState<string | null>(null);
  const restoreResumeBranch = useCallback(
    (resumeState: Agents.ResumeState, messages: TMessage[], activeConversationId: string) => {
      const targetMessageId = getResumeBranchTargetMessageId(resumeState, messages);
      const branchIndexes = getBranchSiblingIndexesForTarget(
        messages,
        targetMessageId,
        activeConversationId,
      );

      for (const { parentMessageId, siblingIdx } of branchIndexes) {
        jotaiStore.set(siblingIdxFamily(siblingKey(parentMessageId)), siblingIdx);
      }
    },
    [jotaiStore],
  );

  /** Pending-steer chips for steers the server still has queued (injected ones
   *  already live inside the resumed aggregatedContent). */
  const steerState = useSteerState();
  const { seedSteerChips, settleAppliedSteerParts, updateActiveGenerationCreatedAt } = steerState;

  // Check for active stream when conversation changes
  const submissionConvoId = currentSubmission?.conversation?.conversationId;
  const loadedMessages = messagesLoaded ? getMessages() : undefined;
  const hasExplicitSubmissionMatch = !!conversationId && submissionConvoId === conversationId;
  const hasHydratedMessageMatch =
    submissionConvoId == null &&
    hasSubmissionUserMessage(currentSubmission, loadedMessages, conversationId);
  const hasActiveSubmissionForThisConvo =
    !!currentSubmission && (hasExplicitSubmissionMatch || hasHydratedMessageMatch);
  const hasStaleSubmissionForDifferentConvo =
    !!currentSubmission && submissionConvoId != null && submissionConvoId !== conversationId;
  /**
   * The first turn of a new chat leaves a submission without a conversation id. Only the history
   * tells whose it is, so until that request has settled it is neither this chat's nor another's.
   */
  const isSubmissionUnplaced = !!currentSubmission && submissionConvoId == null && !messagesLoaded;
  /**
   * A submission only stands in for an attachment while one is actually live.
   * The FINAL path never clears the atom, so a pane that just finished a run
   * keeps holding the submission it completed — bookkeeping, not a stream.
   *
   * Two signals, because neither covers the whole lifetime on its own.
   * `isSubmitting` is raised by `ask` before a submission is installed and held
   * across reconnect backoff, so sends and recovery both read as attached. It
   * is not raised for a resumed attachment until that stream opens, though, and
   * this effect installs the submission well before then — so an announcement
   * landing in that window would tear down the attachment it had just built.
   * The generation epoch closes it: this hook stamps it immediately before
   * installing a resume submission, `subscribeToStream` stamps it for every
   * other attachment, and terminal teardown is what clears it.
   */
  const hasLiveSubmissionForThisConvo =
    hasActiveSubmissionForThisConvo && (isSubmitting || attachedGenerationCreatedAt != null);

  const owed = useOwedSuccessor({
    conversationId,
    resumableEnabled,
    attachedGenerationCreatedAt,
    hasLiveSubmissionForThisConvo,
  });
  const { queuedTurnReceipts } = owed;

  const shouldCheck =
    resumableEnabled &&
    messagesLoaded && // Wait for messages to load before checking
    startupConfigSettled && // The forced retention mode decides the rebuilt submission's temporary state
    !hasActiveSubmissionForThisConvo && // Allow if no submission or a confirmed stale submission
    !!conversationId &&
    conversationId !== Constants.NEW_CONVO &&
    processedConvoRef.current !== conversationId; // Don't re-check processed convos

  const detachedConversation =
    shouldCheck && jotaiStore.get(detachedRunByConvoId(conversationId))
      ? conversationId
      : undefined;
  // A returning pane must not share a status request issued before it left.
  const visit = useMemo(() => (detachedConversation ? v4() : undefined), [detachedConversation]);

  const {
    data: streamStatus,
    dataUpdatedAt: streamStatusUpdatedAt,
    isSuccess,
    isFetching,
    isError,
  } = streamHost.useStreamStatus(conversationId, shouldCheck, visit);

  useEffect(() => {
    console.log('[ResumeOnLoad] Effect check', {
      resumableEnabled,
      conversationId,
      messagesLoaded,
      hasCurrentSubmission: !!currentSubmission,
      currentSubmissionConvoId: currentSubmission?.conversation?.conversationId,
      isSuccess,
      isFetching,
      streamStatusActive: streamStatus?.active,
      streamStatusStreamId: streamStatus?.streamId,
      processedConvoRef: processedConvoRef.current,
    });

    if (!resumableEnabled || !conversationId || conversationId === Constants.NEW_CONVO) {
      console.log('[ResumeOnLoad] Skipping - not enabled or new convo');
      return;
    }

    const run = `${conversationId}:${streamStatus?.createdAt}`;
    // Wait for messages to load to avoid race condition where sync overwrites then DB overwrites
    if (!messagesLoaded && overdueGap !== run) {
      console.log('[ResumeOnLoad] Waiting for messages to load');
      return;
    }

    if (!startupConfigSettled) {
      return;
    }

    // Don't resume if we already have an active submission FOR THIS CONVERSATION
    // A stale submission with undefined/different conversationId should not block us
    if (hasActiveSubmissionForThisConvo) {
      console.log('[ResumeOnLoad] Skipping - already have active submission for this conversation');
      // Mark as processed so we don't try again
      processedConvoRef.current = conversationId;
      return;
    }

    // If there's a stale submission for a different conversation, log it but continue
    if (hasStaleSubmissionForDifferentConvo) {
      console.log(
        '[ResumeOnLoad] Found stale submission for different conversation, will check for resume',
        {
          staleConvoId: submissionConvoId,
          currentConvoId: conversationId,
        },
      );
    }

    // Wait for stream status query to complete (including background refetches
    // that may replace a stale cached result with fresh data)
    if (!isSuccess || !streamStatus || isFetching) {
      console.log('[ResumeOnLoad] Waiting for stream status query');
      return;
    }

    const epoch = jotaiStore.get(activeGenerationCreatedAtByConvoId(conversationId));
    if (isOlderStatus(streamStatus, epoch)) {
      return;
    }

    /** A 409 handoff holds the pane busy while history loads. A status read can
     * replace its cached snapshot before a stream opens. The job still names
     * its generation when a missing message id prevents a terminal outcome. */
    const terminalEpoch =
      streamStatus.terminalOutcome?.createdAt ??
      (streamStatus.status === 'complete' ||
      streamStatus.status === 'aborted' ||
      streamStatus.status === 'error'
        ? streamStatus.createdAt
        : undefined);
    if (
      epoch != null &&
      streamStatus.active === false &&
      terminalEpoch != null &&
      terminalEpoch >= epoch &&
      supportsGenerationProtocolV2(streamStatus) &&
      paneConversationId === conversationId &&
      jotaiStore.get(submissionByIndex(runIndex)) == null &&
      jotaiStore.get(isSubmittingFamily(runIndex)) &&
      updateActiveGenerationCreatedAt(conversationId, null, epoch)
    ) {
      if (routeConversationId === Constants.NEW_CONVO) {
        updateActiveGenerationCreatedAt(Constants.NEW_CONVO, null, epoch);
        jotaiStore.set(pendingApprovalActionFamily(Constants.NEW_CONVO), null);
      }
      jotaiStore.set(isSubmittingFamily(runIndex), false);
      jotaiStore.set(showStopButtonByIndex(runIndex), false);
      setSubmissionStart(null);
      processedConvoRef.current = null;
    }

    const statusPendingAction =
      streamStatus.pendingAction ?? streamStatus.resumeState?.pendingAction;
    if (statusPendingAction != null) {
      jotaiStore.set(pendingApprovalActionFamily(conversationId), statusPendingAction);
    } else if (!streamStatus.active) {
      jotaiStore.set(pendingApprovalActionFamily(conversationId), null);
    }

    /** useResumableSSE detected that this conversation-scoped stream now
     * belongs to a newer generation. It cleared the stale submission and
     * cached the replacement snapshot; allow the same conversation to be
     * processed again so this epoch becomes the active resume submission. */
    const generationProtocolVersion = getGenerationProtocolVersion(streamStatus);
    const isGenerationProtocolV2 = supportsGenerationProtocolV2(streamStatus);
    const handoffGenerationKey =
      isGenerationProtocolV2 &&
      streamStatus.generationHandoff === true &&
      streamStatus.createdAt != null
        ? `${conversationId}:${streamStatus.createdAt}`
        : null;
    if (
      currentSubmission == null &&
      handoffGenerationKey != null &&
      consumedHandoffGenerationRef.current !== handoffGenerationKey &&
      streamStatus.active &&
      processedConvoRef.current === conversationId
    ) {
      processedConvoRef.current = null;
    }

    if (
      streamStatus.active &&
      streamStatus.streamId &&
      submissionConvoId == null &&
      resumeStateMatchesSubmission(streamStatus, currentSubmission)
    ) {
      console.log('[ResumeOnLoad] Skipping - active submission matches stream status', {
        streamId: streamStatus.streamId,
        currentConvoId: conversationId,
        userMessageId: currentSubmission?.userMessage?.messageId,
      });
      processedConvoRef.current = conversationId;
      return;
    }

    // Don't process the same conversation twice
    if (processedConvoRef.current === conversationId) {
      console.log('[ResumeOnLoad] Skipping - already processed this conversation');
      return;
    }

    if (!streamStatus.active || !streamStatus.streamId) {
      console.log('[ResumeOnLoad] No active job to resume for:', conversationId);
      settleFinishedRun({
        jotaiStore,
        cache,
        drawn: drawnRef.current,
        steers: steerState,
        conversationId,
        streamStatus,
        streamStatusUpdatedAt,
        queuedTurnReceipts,
        getMessages,
        generationProtocolVersion,
      });
      processedConvoRef.current = conversationId;
      return;
    }

    /**
     * A run found by asking, with nothing having announced it, may not be the first this pane
     * missed: another can have started and finished since the history was read, and the
     * submission built here carries that history into the cache when the run ends. So the
     * history is read first, and the run is attached to once a read asked for after it was
     * found has landed. A read that failed attaches nothing; the next heartbeat asks again.
     */
    if (unannouncedRef.current === conversationId) {
      const asked = precededRef.current?.run === run ? precededRef.current : null;
      const landed =
        asked != null && (cache.messagesUpdatedAt(conversationId) ?? 0) >= asked.askedAt;
      if (!landed) {
        if (asked?.arm !== externalRunArm) {
          precededRef.current = { run, askedAt: Date.now(), arm: externalRunArm };
          cache.invalidateMessages(conversationId);
        }
        return;
      }
      unannouncedRef.current = null;
      precededRef.current = null;
    }

    /**
     * A run that began as the one before it ended can be found before this pane has that turn:
     * its stream was refused, or the history was read too early to hold the answer. The run
     * names the message its question answers, so a history without it, or with only a part of it,
     * is read again first, once.
     * That read may bring nothing, be retried or hang: the run is attached to when it is over,
     * and a heartbeat later at the latest. On `/c/new` no history query fills the pane, so there
     * is nothing to read there.
     */
    const answered = streamStatus.resumeState?.userMessage?.parentMessageId;
    if (
      answered &&
      answered !== Constants.NO_PARENT &&
      gapRef.current !== run &&
      conversationId === routeConversationId &&
      getMessages()?.some(
        ({ messageId, unfinished }) => messageId === answered && unfinished !== true,
      ) !== true
    ) {
      gapRef.current = run;
      clearTimeout(gapTimerRef.current);
      gapTimerRef.current = setTimeout(() => setOverdueGap(run), ACTIVE_JOB_REARM_INTERVAL_MS);
      cache.invalidateMessages(conversationId);
      return;
    }

    /** Still generating: a marker left for this run stays until the resume's stream delivers its
     *  end or its recovery reads it from history, and the resume's start retires a marker left
     *  for any other run, so the job deleted between this read and the attach is not lost. */
    processedConvoRef.current = conversationId;
    if (handoffGenerationKey != null) {
      consumedHandoffGenerationRef.current = handoffGenerationKey;
    }
    if (streamStatus.createdAt != null) {
      jotaiStore.set(attachRunApprovalAtom, {
        conversationId,
        createdAt: streamStatus.createdAt,
        mode: streamStatus.codeApprovalMode,
        askedAt: streamStatus.askedAt,
      });
      updateActiveGenerationCreatedAt(
        conversationId,
        streamStatus.createdAt,
        undefined,
        generationProtocolVersion,
      );
    }

    console.log('[ResumeOnLoad] Found active job, creating submission...', {
      streamId: streamStatus.streamId,
      status: streamStatus.status,
      resumeState: streamStatus.resumeState,
    });

    const messages = getMessages() || [];
    /** Fill the elapsed baseline only when none survives: a reattach to the run
     *  this session already anchored keeps its original start (the atom outlives
     *  the submission). A run it never anchored — after a reload, or started by
     *  another client — rebuilds the real baseline from the server-computed
     *  generation age, which keeps both clocks comparing only to themselves.
     *  The age is subtracted from the moment the status RESPONSE arrived
     *  (`dataUpdatedAt`), not from now: this effect trails the response behind
     *  `messagesLoaded`, and a slow history fetch would silently shrink the
     *  reading. Raw `createdAt` (an older server) still beats counting from
     *  attach; the indicator clamps whatever skew that carries. */
    setSubmissionStart((prev) => {
      if (prev != null) {
        return prev;
      }
      if (streamStatus.elapsedMs != null) {
        return (streamStatusUpdatedAt || Date.now()) - streamStatus.elapsedMs;
      }
      return streamStatus.createdAt ?? Date.now();
    });

    if (streamStatus.resumeState) {
      if (streamStatus.resumeState.userMessage?.messageId) {
        jotaiStore.set(queuedMessagesByConvoId(conversationId), (prev) =>
          pruneConfirmedQueuedMessages(prev, {
            userMessageIds: [streamStatus.resumeState!.userMessage!.messageId],
          }),
        );
      }
      restoreResumeBranch(streamStatus.resumeState, messages, conversationId);
      seedSteerChips(
        conversationId,
        streamStatus.resumeState.pendingSteers ?? [],
        streamStatus.createdAt,
        generationProtocolVersion,
      );
      // Restore the server's pending snapshot before settling inline steer
      // parts. A steer present in both views was applied during the snapshot
      // boundary and must finish absent, never resurrected as a chip.
      settleAppliedSteerParts(conversationId, [
        ...messages,
        ...(streamStatus.resumeState.aggregatedContent ?? []),
      ]);
      const submission = buildSubmissionFromResumeState(
        streamStatus.resumeState,
        streamStatus.streamId,
        messages,
        conversationId,
        streamStatus.createdAt,
        generationProtocolVersion,
        streamStatus.isTemporary === true || isRetentionForced,
      );
      setSubmission(submission);
    } else {
      setSubmission(
        buildMinimalResumeSubmission({
          messages,
          conversationId,
          streamId: streamStatus.streamId,
          createdAt: streamStatus.createdAt,
          aggregatedContent: streamStatus.aggregatedContent,
          isTemporary: streamStatus.isTemporary === true || isRetentionForced,
          generationProtocolVersion,
        }),
      );
    }
  }, [
    conversationId,
    routeConversationId,
    paneConversationId,
    runIndex,
    resumableEnabled,
    messagesLoaded,
    hasActiveSubmissionForThisConvo,
    submissionConvoId,
    hasStaleSubmissionForDifferentConvo,
    currentSubmission,
    isSuccess,
    isFetching,
    streamStatus,
    streamStatusUpdatedAt,
    queuedTurnReceipts,
    cache,
    getMessages,
    setSubmission,
    setSubmissionStart,
    restoreResumeBranch,
    steerState,
    seedSteerChips,
    settleAppliedSteerParts,
    updateActiveGenerationCreatedAt,
    jotaiStore,
    externalRunArm,
    overdueGap,
    isRetentionForced,
    startupConfigSettled,
  ]);

  // Reset processedConvoRef when conversation changes to allow re-checking
  useEffect(() => {
    // Always reset when conversation changes - this allows resuming when navigating back
    if (conversationId !== processedConvoRef.current) {
      console.log('[ResumeOnLoad] Resetting processedConvoRef for new conversation:', {
        old: processedConvoRef.current,
        new: conversationId,
      });
      processedConvoRef.current = null;
      consumedHandoffGenerationRef.current = null;
      answeredActiveJobRef.current = null;
      unannouncedRef.current = null;
      precededRef.current = null;
    }
  }, [conversationId]);

  /** The route can name a conversation before this pane has loaded it; until then the endpoint
   *  that decides resumability is the previous conversation's, so the request waits. */
  useResumeAnnouncements({
    conversationId,
    resumableEnabled,
    owed,
    processedConvoRef,
    answeredActiveJobRef,
    unannouncedRef,
    setExternalRunArm,
    setSubmission,
    routeConversationLoaded: currentConversation?.conversationId === conversationId,
    isSubmissionUnplaced,
    hasActiveSubmissionForThisConvo,
    hasLiveSubmissionForThisConvo,
    attachedGenerationCreatedAt,
  });

  /**
   * A part of a complete answer is not its end while the read for the rest is on its way. That
   * read may fail or hang: the wait is over with it, and a heartbeat later at the latest.
   */
  const terminal = streamStatus?.terminalOutcome;
  const rest =
    conversationId && isReplyOutdated(terminal, getMessages())
      ? `${conversationId}:${terminal?.createdAt}`
      : null;
  const drawn = conversationId ? drawnRef.current.get(conversationId) : undefined;
  const awaitsRest =
    rest != null &&
    restSettled !== rest &&
    (!messagesLoaded || !hasDrawn(cache, drawn, conversationId ?? '', terminal?.createdAt));

  useEffect(() => {
    if (rest == null) {
      return;
    }
    const timer = setTimeout(() => setRestSettled(rest), ACTIVE_JOB_REARM_INTERVAL_MS);
    return () => clearTimeout(timer);
  }, [rest]);

  useEffect(() => {
    if (messagesLoaded) {
      if (rest != null && restRef.current === rest) {
        setRestSettled(rest);
      }
      restRef.current = null;
      return;
    }
    /** A read that was under way before this run's own one was asked for does not count. */
    const asked = conversationId ? drawnRef.current.get(conversationId) : undefined;
    restRef.current = asked != null && asked.createdAt === terminal?.createdAt ? rest : null;
  }, [rest, messagesLoaded, conversationId, terminal?.createdAt]);

  return (
    resumableEnabled &&
    Boolean(conversationId) &&
    conversationId !== Constants.NEW_CONVO &&
    !isSubmitting &&
    (attachedGenerationCreatedAt != null ||
      awaitsRest ||
      (!hasActiveSubmissionForThisConvo &&
        processedConvoRef.current !== conversationId &&
        (isFetching ||
          !messagesLoaded ||
          !startupConfigSettled ||
          (isSuccess && streamStatus?.active === true && Boolean(streamStatus.streamId)) ||
          (!isSuccess && isError !== true))))
  );
}

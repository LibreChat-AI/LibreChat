import { Constants } from 'librechat-data-provider';
import type { TSubmission, TMessage } from 'librechat-data-provider';
import type { ResumableHost, MountContext } from './host';
import type { StartGenerationResult } from './start';
import type { ResumeSubmission } from './resume';
import type { ResumableRun } from './run';
import { resolvePredecessorMismatch, handoffStartToReplacement } from './outcomes';
import { startGeneration, isDraftSubmission } from './launch';
import { isInitialNewConversation } from './messages';
import { attachResumableStream } from './attach';
import { getRecoverySteerId } from './start';
import { settleStart } from './settled';

/**
 * The pane no longer serves a submission: close the connection without dispatching a cancel
 * (navigation must not abort the generation) and drop the pending re-attach.
 */
export function releaseSubmission(run: ResumableRun, host: ResumableHost): void {
  host.logger.log('ResumableSSE', 'No submission, cleaning up');
  // Clear reconnect timeout if submission is cleared
  run.clearReconnectTimeout();
  run.stopForegroundReattach?.();
  run.stopForegroundReattach = null;
  // Close SSE but do NOT dispatch cancel - navigation should not abort
  run.stream?.abort();
  run.stream = null;
  host.pane.setStreamId(null);
  run.reconnectAttempt = 0;
  run.submission = null;
  run.mountedSubmission = null;
}

/** Attaches the stream a start named, creating the new chat's optimistic records first. */
function attachStartedStream(
  { run, host, submission, signal }: MountContext,
  startResult: Extract<StartGenerationResult, { status: 'stream' }>,
): void {
  const {
    streamId: newStreamId,
    resumed,
    generationCreatedAt,
    generationProtocolVersion,
  } = startResult;
  host.pane.setStreamId(newStreamId);
  // Optimistically add to active jobs
  host.cache.addActiveJob(newStreamId);
  // Queue title generation when this turn starts a new conversation (unless the server explicitly
  // reports titles are off) or retries a title for an untitled existing conversation.
  // Skip temporary conversations: the server never generates titles for them.
  const isNewConvo = isInitialNewConversation(submission);
  if (!submission.isTemporary) {
    if (isNewConvo && startResult.titlePending !== false) {
      host.cache.queueTitleGeneration(newStreamId);
    } else if (!isNewConvo && startResult.titlePending === true) {
      host.cache.queueTitleGeneration(newStreamId, { retry: true });
    } else if (!isNewConvo && resumed) {
      queueRestoredTitle(host, submission, { retry: true });
    }
  }
  // The host adopts the composer before the address bar leaves its source route.
  const streamSubmission = host.cache.addOptimisticConversation(newStreamId, submission);
  if (isNewConvo) {
    run.optimisticStreamIds.add(newStreamId);
    host.pane.replaceNewConversationUrl(newStreamId);
  }
  run.submission = streamSubmission;
  // A deduped retry (status: 'resumed') attaches to an already-running stream, so
  // subscribe with resume=true to replay its state instead of only live events.
  attachResumableStream(run, host, {
    streamId: newStreamId,
    submission: streamSubmission,
    isResume: resumed,
    generationCreatedAt,
    generationProtocolVersion,
    signal,
  });
}

/** Acts on what the generation start reported. */
async function settleStartResult(
  mount: MountContext,
  startResult: StartGenerationResult,
): Promise<void> {
  let replacementStart = startResult.status === 'replaced' ? startResult : null;
  let knownReplacementStatus = null;

  if (startResult.status === 'predecessor_mismatch') {
    const resolved = await resolvePredecessorMismatch(mount, startResult);
    if (resolved == null) {
      return;
    }
    ({ replacementStart, knownReplacementStatus } = resolved);
  }

  if (replacementStart != null) {
    await handoffStartToReplacement(mount, replacementStart, knownReplacementStatus);
    return;
  }
  if (startResult.status === 'predecessor_mismatch') {
    // Every mismatch path above either hands off or reconciles.
    return;
  }
  if (startResult.status === 'settled') {
    await settleStart(mount, startResult);
    return;
  }
  if (startResult.status !== 'stream') {
    return;
  }
  const { parentMessageId, streamId } = startResult;
  const { submission, host } = mount;
  if (parentMessageId == null || parentMessageId === submission.userMessage.parentMessageId) {
    attachStartedStream(mount, startResult);
    return;
  }
  let messages = submission.messages;
  if (!messages?.some((row) => row.messageId === parentMessageId)) {
    try {
      const fetched = await host.cache.fetchMessages(streamId, true);
      if (!mount.isCurrent()) return;
      if (
        Array.isArray(fetched) &&
        fetched.some((row: TMessage) => row.messageId === parentMessageId)
      ) {
        const omit = new Set([
          submission.userMessage.messageId,
          submission.initialResponse?.messageId,
          startResult.responseMessageId,
        ]);
        messages = (fetched as TMessage[]).filter((row) => !omit.has(row.messageId));
      }
    } catch {
      host.logger.warn('ResumableSSE', 'Could not fetch the acknowledged parent history');
    }
  }
  if (!mount.isCurrent()) return;
  attachStartedStream(
    {
      ...mount,
      submission: {
        ...submission,
        messages,
        userMessage: { ...submission.userMessage, parentMessageId },
      },
    },
    startResult,
  );
}

/** A reload forgets which titles were pending, and a resumed first turn's title no longer rides
 *  its chat stream: an untitled chat re-attached here asks again whether one is on the way. */
function queueRestoredTitle(
  host: MountContext['host'],
  submission: MountContext['submission'],
  options?: { retry?: boolean },
) {
  const conversationId = submission.conversation?.conversationId;
  if (!conversationId || conversationId === Constants.NEW_CONVO || submission.isTemporary) {
    return;
  }
  const conversation = host.cache.getConversation(conversationId) ?? submission.conversation;
  const title = conversation?.title;
  if (
    conversation?.titleSetByUser === true ||
    (title != null && title !== '' && title !== 'New Chat')
  ) {
    return;
  }
  host.cache.queueTitleGeneration(
    conversationId,
    options?.retry ? { restored: true, retry: true } : { restored: true },
  );
}

/** Starts the submission's generation, or re-attaches to the one it resumes. */
async function initStream(
  mount: MountContext,
  resume: Partial<Pick<ResumeSubmission, 'resumeStreamId' | 'resumeGenerationCreatedAt'>> &
    Pick<ResumeSubmission, 'resumeGenerationProtocolVersion'>,
  transportSignal: AbortSignal,
): Promise<void> {
  const { run, host, submission, signal, isCurrent } = mount;
  const { resumeStreamId, resumeGenerationCreatedAt, resumeGenerationProtocolVersion } = resume;
  if (!isCurrent()) {
    return;
  }

  host.usage.bindResponse(submission);
  host.pane.setIsSubmitting(true);
  /** Starting a new generation is the one interval where `isSubmitting`
   *  is true but no generation epoch exists yet. Clear any prior epoch and
   *  withhold live Stop/steer controls; the composer can still queue input.
   *  The attach exposes controls once the POST/resume installs the
   *  server-provided epoch. */
  const submissionConversationId = submission.conversation?.conversationId ?? Constants.NEW_CONVO;
  if (!resumeStreamId || resumeGenerationCreatedAt == null) {
    host.pane.setGenerationEpoch(resumeStreamId ?? submissionConversationId, null);
  }
  host.pane.setShowStopButton(false);

  if (resumeStreamId) {
    if (!isCurrent()) {
      return;
    }
    // Resume: just subscribe to existing stream, don't start new generation
    host.logger.log('ResumableSSE', 'Resuming existing stream:', resumeStreamId);
    host.pane.setStreamId(resumeStreamId);
    // Optimistically add to active jobs (in case it's not already there)
    host.cache.addActiveJob(resumeStreamId);
    queueRestoredTitle(host, submission);
    attachResumableStream(run, host, {
      streamId: resumeStreamId,
      submission,
      isResume: true,
      generationCreatedAt: resumeGenerationCreatedAt,
      generationProtocolVersion: resumeGenerationProtocolVersion,
      signal,
    });
    return;
  }
  // New generation: start and then subscribe
  host.logger.log('ResumableSSE', 'Starting NEW generation');
  const startResult = await startGeneration(run, host, submission, signal, transportSignal);
  if (!isCurrent()) {
    return;
  }
  if (startResult) {
    await settleStartResult(mount, startResult);
  } else {
    host.logger.error('ResumableSSE', 'Failed to get streamId from startGeneration');
  }
}

/**
 * The pane is moving off a run that is still generating (another chat, a new chat, or an
 * unmount): the server keeps going with no subscriber and deletes the job when done, so no
 * terminal event will reach the queue drain. Remember the run; on return its end is read from
 * history. Only a run whose identity the server confirmed (its epoch, and the user message
 * `created` or a resume's sync named) is remembered, and not a regeneration, a run that
 * already published its end, or one the user stopped.
 */
function rememberDetachedRun(run: ResumableRun, host: ResumableHost): void {
  const closing = run.submission;
  const closingConvoId = closing?.conversation?.conversationId;
  const closingUserMessageId = closing?.userMessage?.messageId;
  const generationCreatedAt = run.subscribedEpoch;
  if (
    !run.runEndPublished &&
    ((run.identityConfirmed && generationCreatedAt != null) || closing?.clientRequestId != null) &&
    closingConvoId != null &&
    closingConvoId !== Constants.NEW_CONVO &&
    closingUserMessageId != null &&
    (generationCreatedAt == null || !host.queue.isStopped(closingConvoId, generationCreatedAt))
  ) {
    host.queue.rememberDetachedRun(closingConvoId, {
      userMessageId: closingUserMessageId,
      responseMessageId: closing?.initialResponse?.messageId,
      generationCreatedAt: run.identityConfirmed ? (generationCreatedAt ?? undefined) : undefined,
      ...(closing?.isRegenerate && { isRegenerate: true }),
      ...(closing?.clientRequestId && { clientRequestId: closing.clientRequestId }),
    });
  }
}

/**
 * The conversation of a new chat's first turn the pane is leaving while it still streams. Until
 * its stream closes, each frame writes the new chat's messages as well as its own, including after
 * the reset that left it. A turn that published its end leaves them for the route to move off,
 * and one the pane did not start never wrote them.
 */
function leavingFirstTurn(run: ResumableRun): string | undefined {
  const conversationId = run.submission?.conversation?.conversationId;
  if (
    run.stream == null ||
    run.runEndPublished ||
    conversationId == null ||
    !run.optimisticStreamIds.has(conversationId)
  ) {
    return undefined;
  }
  return conversationId;
}

/**
 * Serves `submission` in the pane: starts its generation (or resumes the one it names) and
 * attaches to the stream. Returns the cleanup that closes the connection without aborting the
 * generation server-side and resets the pane's controls.
 */
export function mountSubmission(
  run: ResumableRun,
  host: ResumableHost,
  submission: TSubmission,
): () => void {
  const { resumeStreamId, resumeGenerationCreatedAt, resumeGenerationProtocolVersion } =
    submission as Partial<ResumeSubmission>;
  host.logger.log('ResumableSSE', 'Effect triggered', {
    conversationId: submission.conversation?.conversationId,
    hasResumeStreamId: !!resumeStreamId,
    resumeStreamId,
    userMessageId: submission.userMessage?.messageId,
  });

  run.submission = submission;
  run.mountedSubmission = submission;
  run.runEndPublished = false;
  run.identityConfirmed = false;
  run.activeRunRenewed = false;
  run.subscribedEpoch = null;
  if (submission.conversation?.conversationId != null) {
    /** A different run starting here owns the conversation's end from now on: an earlier run
     *  this pane left is superseded, and a Stop belonged to that earlier run. Reattaching to
     *  the same generation keeps both, since that run's end is still owed and it was stopped. */
    host.queue.clearSupersededMarkers(
      submission.conversation.conversationId,
      (generationCreatedAt) =>
        resumeStreamId != null &&
        resumeGenerationCreatedAt != null &&
        generationCreatedAt === resumeGenerationCreatedAt,
    );
  }
  const startController = new AbortController();
  const { signal } = startController;
  const transport = new AbortController();
  const mount: MountContext = {
    run,
    host,
    submission,
    signal,
    isCurrent: () => !signal.aborted && run.submission === submission,
  };

  /* Fire-and-forget, but not silent: this sets the submitting flags before
     it does any work, so a throw would leave the composer generating with no
     stream, no final event and no way back but a reload. */
  initStream(
    mount,
    {
      resumeStreamId,
      resumeGenerationCreatedAt,
      resumeGenerationProtocolVersion: resumeGenerationProtocolVersion ?? 1,
    },
    transport.signal,
  ).catch((error: unknown) => {
    host.logger.error('[useResumableSSE] Failed to start the stream', error);
    host.pane.setIsSubmitting(false);
    host.pane.setShowStopButton(false);
    host.pane.setSubmission(null);
  });

  return () => {
    host.logger.log('ResumableSSE', 'Cleanup - closing SSE, resetting UI state');
    const firstTurn = leavingFirstTurn(run);
    const detachedQueue =
      !run.runEndPublished &&
      !resumeStreamId &&
      isInitialNewConversation(submission) &&
      host.queue.detachFirstQueue?.(submission, firstTurn);
    startController.abort();
    // A pending POST can still name the queue owner, refuse a departed chat's turn, or
    // fail ambiguously and need its queued row restored to the departed conversation.
    const observe =
      !run.runEndPublished &&
      !resumeStreamId &&
      run.stream == null &&
      ((host.trackDraft != null && isDraftSubmission(submission)) ||
        (submission.queuedMessageOrigin != null && getRecoverySteerId(submission) == null));
    if ((!detachedQueue && !observe) || firstTurn != null) transport.abort();
    // Cleanup on unmount/navigation - close connection but DO NOT abort backend
    // Reset UI state so it doesn't leak to other conversations
    // If user returns to this conversation, useResumeOnLoad will restore the state
    run.clearReconnectTimeout();
    run.cancelRetryFrames();
    run.stopForegroundReattach?.();
    run.stopForegroundReattach = null;
    // Reset reconnect counter before closing (so abort handler doesn't think we're reconnecting)
    run.reconnectAttempt = 0;
    rememberDetachedRun(run, host);
    run.stream?.abort();
    run.stream = null;
    // Clear handler maps to prevent memory leaks and stale state
    host.events.clearStepMaps();
    /** After the abort and the cancelled frame flush, so nothing of the turn can write it back. */
    if (firstTurn != null) {
      host.cache.releaseNewConversation(firstTurn);
    }
    // Reset UI state on ordinary cleanup. A generation handoff already
    // cached the replacement and must remain non-idle until resume-on-load
    // installs its epoch-fenced submission.
    if (!run.replacementHandoff) {
      host.pane.setIsSubmitting(false);
      host.pane.setShowStopButton(false);
    }
    run.replacementHandoff = false;
  };
}

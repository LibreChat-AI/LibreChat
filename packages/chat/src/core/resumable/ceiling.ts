import type { StreamStatusResponse } from './host';
import type { TerminalContext } from './terminal';
import {
  restoreLiveStatus,
  handoffToReplacement,
  settleOptimisticConversation,
  clearPendingApprovalForTerminal,
  clearAttachedGenerationCreatedAt,
} from './terminal';
import { GENERATION_PROTOCOL_VERSION, supportsGenerationProtocolV2 } from '../protocol';
import { readTerminalHistory, showHistory } from './history';
import { completedResponseMessageId } from './messages';
import { getRecoverySteerId } from './start';
import { isOlderStatus } from './host';

/**
 * The connection failed past the last retry. The transport gave up, not necessarily the
 * generation: a status read decides whether to keep waiting on it (or hand it to a newer
 * epoch), and only a status that proves it terminal settles the run from durable history.
 */
export async function settleAfterRetryCeiling(ctx: TerminalContext): Promise<void> {
  const { sub, host } = ctx;
  const { run, generationCreatedAt, generationProtocolVersion } = sub;
  const currentStreamId = sub.streamId;
  host.logger.error('ResumableSSE', 'Max reconnect attempts reached');
  sub.close();
  host.events.flushPendingDeltas();
  const recoveryConvoId = sub.submission.conversation?.conversationId ?? currentStreamId;
  let status: StreamStatusResponse | undefined;
  try {
    status = await host.fetchStatus(recoveryConvoId);
    if (!sub.isCurrent()) {
      return;
    }
  } catch (error) {
    if (!sub.isCurrent()) {
      return;
    }
    host.logger.warn('ResumableSSE', 'Could not determine job state after reconnect limit', {
      conversationId: recoveryConvoId,
      error,
    });
  }

  if (
    status != null &&
    (isOlderStatus(status, generationCreatedAt) ||
      (generationProtocolVersion === GENERATION_PROTOCOL_VERSION &&
        !supportsGenerationProtocolV2(status)))
  ) {
    // Neither an older snapshot nor a legacy responder can settle this generation.
    status = undefined;
  }

  if (
    status?.active === true &&
    status.createdAt != null &&
    (generationCreatedAt == null || status.createdAt !== generationCreatedAt)
  ) {
    const handedOff = await handoffToReplacement(ctx, recoveryConvoId, status);
    if (!sub.isCurrent()) {
      return;
    }
    if (handedOff) {
      return;
    }
    run.reconnectAttempt = 0;
    sub.scheduleReattach(30_000);
    return;
  }

  if (status?.active === true) {
    // The transport gave up, not the generation. Keep the active-job
    // marker and accepted chips intact, then release this stale
    // submission so useResumeOnLoad can establish a fresh attachment.
    host.cache.setStreamStatus(recoveryConvoId, status);
    restoreLiveStatus(ctx, recoveryConvoId, status, status.createdAt, generationProtocolVersion);
    host.pane.setIsSubmitting(true);
    host.pane.setShowStopButton(generationCreatedAt != null);
    run.reconnectAttempt = 0;
    sub.scheduleReattach(30_000);
    return;
  }

  if (status == null) {
    // An inconclusive status read is still not proof of termination.
    // Preserve server/client ownership and let the normal resume-on-load
    // status query retry rather than duplicating accepted words.
    host.cache.invalidateStreamStatus(recoveryConvoId);
    host.pane.setIsSubmitting(true);
    host.pane.setShowStopButton(generationCreatedAt != null);
    run.reconnectAttempt = 0;
    sub.scheduleReattach(30_000);
    return;
  }

  await settleTerminalRun(ctx, status);
}

/**
 * The status endpoint proved the conversation's run terminal, be it this attachment's own or a
 * newer one that replaced it. Reconciles persisted content before recovering leftovers, just
 * like the 404 path, and releases the pane.
 */
export async function settleTerminalRun(
  ctx: TerminalContext,
  status: StreamStatusResponse,
): Promise<void> {
  const { sub, host } = ctx;
  const { run, generationCreatedAt, generationProtocolVersion } = sub;
  const currentStreamId = sub.streamId;
  const recoveryConvoId = sub.conversationId();
  run.cancelSteerRetryFrames();
  const history = await readTerminalHistory(ctx, recoveryConvoId, {
    fallback: true,
    retry: status.status === 'complete' || status.terminalOutcome?.status === 'complete',
    epoch: status.terminalOutcome?.createdAt ?? status.createdAt ?? generationCreatedAt,
  });
  if (history.deferred || !sub.isCurrent()) return;
  const persistedMessages = history.messages;

  const authoritativeValues = [
    ...(persistedMessages ?? []),
    ...(status.resumeState?.aggregatedContent ?? status.aggregatedContent ?? []),
  ];
  const confirmedV2Terminal =
    generationProtocolVersion === GENERATION_PROTOCOL_VERSION &&
    supportsGenerationProtocolV2(status);
  const reconciledIds = new Set(host.steers.appliedIds(authoritativeValues));
  host.steers.settleApplied(recoveryConvoId, authoritativeValues);
  const canRecoverTerminalSteers = generationProtocolVersion === 1 || confirmedV2Terminal;
  const unrecovered = canRecoverTerminalSteers ? (status.unrecoveredSteers ?? []) : [];
  if (unrecovered.length > 0) {
    const recoverySteerId = getRecoverySteerId(sub.submission);
    host.steers.convertToQueued(recoveryConvoId, unrecovered, {
      generationProtocolVersion,
      ...(recoverySteerId != null && {
        allowPreviouslyConvertedIds: [recoverySteerId],
      }),
    });
    for (const steer of unrecovered) {
      reconciledIds.add(steer.steerId);
      if (steer.clientSteerId) {
        reconciledIds.add(steer.clientSteerId);
      }
    }
  }
  if (persistedMessages && (generationProtocolVersion === 1 || confirmedV2Terminal)) {
    host.steers.convertLocalToQueued(recoveryConvoId, {
      excludeSteerIds: reconciledIds,
      generationProtocolVersion,
    });
  }

  host.events.resetLive(sub.liveSubmission());
  host.cache.removeActiveJob(currentStreamId);
  clearAttachedGenerationCreatedAt(ctx);
  clearPendingApprovalForTerminal(ctx, recoveryConvoId);
  if (!(await settleOptimisticConversation(ctx, recoveryConvoId))) {
    return;
  }
  if (persistedMessages) {
    showHistory(host, sub.userMessage?.messageId, persistedMessages);
  }
  sub.retired = true;
  host.pane.setIsSubmitting(false);
  host.pane.setShowStopButton(false);
  let recoveryOutcome: 'completed' | 'aborted' | 'error' = 'error';
  const outcome = status.terminalOutcome?.status ?? status.status;
  if (outcome === 'complete' && persistedMessages != null) {
    recoveryOutcome = 'completed';
  } else if (outcome === 'aborted') {
    recoveryOutcome = 'aborted';
  }
  const recoveredResponseMessageId =
    recoveryOutcome === 'completed'
      ? completedResponseMessageId(
          persistedMessages,
          status.terminalOutcome?.userMessageId ?? sub.userMessage?.messageId,
          status.terminalOutcome?.responseMessageId ??
            status.resumeState?.responseMessageId ??
            sub.submission.initialResponse?.messageId,
        )
      : undefined;
  host.pane.publishRunEnd({
    conversationId: recoveryConvoId,
    outcome: recoveryOutcome,
    endedAt: run.scheduler.now(),
    generationCreatedAt:
      status.terminalOutcome?.createdAt ?? status.createdAt ?? generationCreatedAt,
    ...(recoveredResponseMessageId != null && {
      responseMessageId: recoveredResponseMessageId,
    }),
  });
  /** Resume-on-load reads the cached status once the pane is free: the one this run was attached
   *  by still calls it active. */
  host.cache.removeStreamStatus(recoveryConvoId);
  host.pane.setSubmission(null);
  host.pane.setStreamId(null);
  run.releaseStream(currentStreamId);
  run.reconnectAttempt = 0;
}

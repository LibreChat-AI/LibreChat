import type { TMessage, TPendingSteer, TAgentQueuedTurnReceipt } from 'librechat-data-provider';
import type { useStore } from 'jotai';
import type { StreamStatusResponse, GenerationProtocolVersion } from '../../../core';
import type useSteerConvert from '../../steering/useSteerConvert';
import type { ChatMessageCache } from '../../chat/host';
import {
  settleFirstQueue,
  parkDetachedRunEnd,
  isDetachedRunManual,
  detachedRunByConvoId,
} from '../../steer/queue';
import { settleFinishedSteers, isQueuedTurnSuccessorOwed } from '../../../core';
import { revealedQueuedTurnFamily } from '../../steer/atoms';

/** The steer chips a finished run settles. */
export type FinishedRunSteers = {
  seedSteerChips: (
    conversationId: string,
    steers: TPendingSteer[] | undefined,
    generationCreatedAt?: number,
  ) => void;
  settleAppliedSteerParts: (conversationId: string, values: unknown[] | undefined) => void;
  convertSteersToQueued: ReturnType<typeof useSteerConvert>;
};

/**
 * Draws a run this pane never attached to. A run the server starts by itself can begin and end
 * between two status reads, and its outcome is then the only trace of it here: it names the
 * reply, and a history without that reply predates the run, so one refetch shows the turn.
 *
 * Only a completed run is read this way, since that is the outcome whose reply is certain to be
 * stored. Asked once per generation: a reply the user has since deleted stays absent, and
 * asking again on every read would refetch the conversation for nothing.
 */
function drawMissedRun(
  cache: Pick<ChatMessageCache, 'invalidateMessages'>,
  drawn: Map<string, number>,
  conversationId: string,
  terminal: StreamStatusResponse['terminalOutcome'],
  messages: TMessage[] | undefined,
): void {
  if (terminal?.status !== 'complete' || drawn.get(conversationId) === terminal.createdAt) {
    return;
  }
  if (messages?.some((message) => message.messageId === terminal.responseMessageId)) {
    return;
  }
  drawn.set(conversationId, terminal.createdAt);
  cache.invalidateMessages(conversationId);
}

/**
 * Settles what a run that ended while this pane was away left behind: the reveal guard of a
 * queued turn that already landed, steers a terminal drain parked, stale local chips, the end
 * of a run the pane left mid-stream, read from the history the server persisted, and the turn
 * of a run it never saw at all.
 */
export function settleFinishedRun({
  jotaiStore,
  cache,
  drawn,
  steers,
  conversationId,
  streamStatus,
  streamStatusUpdatedAt,
  queuedTurnReceipts,
  getMessages,
  generationProtocolVersion,
}: {
  jotaiStore: ReturnType<typeof useStore>;
  cache: Pick<ChatMessageCache, 'messagesUpdatedAt' | 'reloadMessages' | 'invalidateMessages'>;
  /** The generation whose missed turn was last refetched for, per conversation. */
  drawn: Map<string, number>;
  steers: FinishedRunSteers;
  conversationId: string;
  streamStatus: StreamStatusResponse;
  streamStatusUpdatedAt: number;
  queuedTurnReceipts: TAgentQueuedTurnReceipt[] | undefined;
  getMessages: () => TMessage[] | undefined;
  generationProtocolVersion: GenerationProtocolVersion;
}): void {
  const revealFamily = revealedQueuedTurnFamily(conversationId);
  const pendingReveal = jotaiStore.get(revealFamily);
  /** A remounted pane may have missed attachment and the quiet-window
   * timer. An expired job has no epoch; require a fresh inactive read
   * after restored history before retiring its surviving handoff guard. */
  const historyUpdatedAt = cache.messagesUpdatedAt(conversationId);
  if (
    pendingReveal != null &&
    streamStatus.active === false &&
    streamStatus.createdAt == null &&
    historyUpdatedAt != null &&
    streamStatusUpdatedAt >= historyUpdatedAt &&
    streamStatusUpdatedAt > Date.parse(pendingReveal.revealedAt) &&
    !isQueuedTurnSuccessorOwed(queuedTurnReceipts) &&
    (getMessages() ?? []).some(
      (message) => message.parentMessageId === pendingReveal.parentMessageId,
    )
  ) {
    jotaiStore.set(revealFamily, null);
  }

  settleFinishedSteers(
    {
      convertToQueued: steers.convertSteersToQueued,
      settleApplied: steers.settleAppliedSteerParts,
      seed: steers.seedSteerChips,
    },
    conversationId,
    { ...streamStatus, generationProtocolVersion },
    getMessages(),
  );
  // A terminal outcome identifies the generation even if its reply replaced an existing row.
  // Legacy or expired outcomes can only be inferred from rows returned by a fresh server read.
  const detachedFamily = detachedRunByConvoId(conversationId);
  const terminal = streamStatus.terminalOutcome;
  if (
    terminal?.clientRequestId &&
    settleFirstQueue(jotaiStore, terminal.clientRequestId, conversationId)
  ) {
    jotaiStore.set(detachedFamily, {
      clientRequestId: terminal.clientRequestId,
      userMessageId: terminal.userMessageId,
      generationCreatedAt: terminal.createdAt,
    });
  }
  const detachedRun = jotaiStore.get(detachedFamily);
  /** A run the pane left mid-stream reloads the history itself, below. */
  if (detachedRun == null) {
    drawMissedRun(cache, drawn, conversationId, terminal, getMessages());
    return;
  }
  if (isDetachedRunManual(jotaiStore.get, conversationId, detachedRun)) {
    jotaiStore.set(detachedFamily, null);
    return;
  }
  if (terminal && terminal.status !== 'complete') {
    parkDetachedRunEnd(jotaiStore, conversationId, detachedRun, undefined, terminal);
    return;
  }
  if (!terminal && (detachedRun.isRegenerate || detachedRun.generationCreatedAt == null)) return;
  cache.reloadMessages(conversationId).then(
    (rows) => {
      parkDetachedRunEnd(jotaiStore, conversationId, detachedRun, rows, terminal);
    },
    () => undefined,
  );
}

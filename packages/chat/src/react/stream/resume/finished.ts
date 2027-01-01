import { APPROVAL_EXPIRED_ERROR, ContentTypes } from 'librechat-data-provider';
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
  queuedMessagesByConvoId,
} from '../../steer/queue';
import {
  settleFinishedSteers,
  isQueuedTurnSuccessorOwed,
  pruneConfirmedQueuedMessages,
} from '../../../core';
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

/** How long after a failed history read the next one for the same run may be made; doubles. */
const REDRAW_MS = 5_000;
/** How many history reads one missed run may cause when each of them fails. */
const REDRAW_LIMIT = 5;

/** The history read a missed run last caused. */
export type MissedRun = {
  /** The generation the read was made for. */
  createdAt: number;
  /** When the read was asked for, on this client's clock. */
  askedAt: number;
  /** How many reads this generation has caused. */
  tries: number;
};

/**
 * Whether the history holds only a part of an answer that the server calls complete. When a page is
 * closed, the server saves what is written so far, and a page loaded again can read that just before
 * the whole answer replaces it.
 */
export const isReplyOutdated = (
  terminal: StreamStatusResponse['terminalOutcome'],
  messages: TMessage[] | undefined,
): boolean =>
  terminal?.status === 'complete' &&
  messages?.some(
    ({ messageId, unfinished }) => messageId === terminal.responseMessageId && unfinished === true,
  ) === true;

/** Whether a history read that was asked for after the run ended has come back. */
export const hasDrawn = (
  cache: Pick<ChatMessageCache, 'messagesUpdatedAt'>,
  read: MissedRun | undefined,
  conversationId: string,
  createdAt: number | undefined,
): boolean =>
  read != null &&
  read.createdAt === createdAt &&
  (cache.messagesUpdatedAt(conversationId) ?? 0) >= read.askedAt;

/**
 * Draws a run this pane never attached to. A run the server starts by itself can begin and end
 * between two status reads, and its outcome is then the only trace of it here: it names the
 * reply, and a history without that reply predates the run, so reading it again shows the turn.
 * So does a history with only a part of it.
 *
 * Expiry can also finish during the status read, after history already loaded the paused reply.
 * Ask again if the reply lacks its notice. Once that read lands it counts as drawn: a
 * reply the user has since deleted stays absent, and asking on every status read would download
 * the conversation again for nothing. A read that failed has drawn nothing and nothing else
 * repeats it, so it is made again, each time after twice the wait and at most `REDRAW_LIMIT`
 * times: a history that cannot be read is not asked for on every heartbeat.
 */
function drawMissedRun(
  cache: Pick<ChatMessageCache, 'invalidateMessages' | 'messagesUpdatedAt'>,
  drawn: Map<string, MissedRun>,
  conversationId: string,
  terminal: StreamStatusResponse['terminalOutcome'],
  messages: TMessage[] | undefined,
): void {
  if (terminal?.status !== 'complete' && !terminal?.approvalExpired) return;
  const reply = messages?.find((message) => message.messageId === terminal.responseMessageId);
  if (reply && !isReplyOutdated(terminal, messages)) {
    if (!terminal.approvalExpired) return;
    const last = reply.content?.[reply.content.length - 1];
    if (last?.type === ContentTypes.ERROR && last.error === APPROVAL_EXPIRED_ERROR) return;
  }
  const now = Date.now();
  const last = drawn.get(conversationId);
  const asked = last?.createdAt === terminal.createdAt ? last : undefined;
  if (asked != null) {
    const landed = hasDrawn(cache, asked, conversationId, terminal.createdAt);
    const waited = now - asked.askedAt >= REDRAW_MS * 2 ** (asked.tries - 1);
    if (landed || asked.tries >= REDRAW_LIMIT || !waited) {
      return;
    }
  }
  drawn.set(conversationId, {
    createdAt: terminal.createdAt,
    askedAt: now,
    tries: (asked?.tries ?? 0) + 1,
  });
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
  /** The history read each conversation's last missed run caused. */
  drawn: Map<string, MissedRun>;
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
  const confirmedTerminal = terminal?.status === 'complete' ? terminal : undefined;
  jotaiStore.set(queuedMessagesByConvoId(conversationId), (prev) =>
    pruneConfirmedQueuedMessages(prev, {
      messages: getMessages(),
      userMessageIds: [confirmedTerminal?.userMessageId],
      clientRequestIds: [confirmedTerminal?.clientRequestId],
    }),
  );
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
  if (
    detachedRun == null ||
    terminal?.approvalExpired ||
    isReplyOutdated(terminal, getMessages())
  ) {
    drawMissedRun(cache, drawn, conversationId, terminal, getMessages());
  }
  if (detachedRun == null) return;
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

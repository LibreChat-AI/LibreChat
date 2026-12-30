import { Constants } from 'librechat-data-provider';
import type {
  RunEnd,
  QueuedMessage,
  DrainAfterAbort,
  QueuedMessageOrigin,
  SettledQueuedTurnReceipt,
} from './types';
import { QUEUE_USAGE_MAX_FILES } from './errors';

/** Well under the server's smallest hold (24h), so no gap between renewals
 *  can outlive one, however long a run pauses. */
export const QUEUE_USAGE_RENEW_INTERVAL_MS: number = 30 * 60 * 1000;

/** Uploads held by local rows; a server-owned row's files are the server's to hold. */
export function collectQueuedFileIds(items: QueuedMessage[]): string[] {
  const fileIds: string[] = [];
  for (const item of items) {
    if (item.server != null) {
      continue;
    }
    for (const file of item.files ?? []) {
      if (typeof file.file_id === 'string' && file.file_id.length > 0) {
        fileIds.push(file.file_id);
      }
    }
  }
  return fileIds;
}

/** The server caps ids per request, so a queue holding more than one batch
 *  has to renew in several. Truncating instead would leave everything after
 *  the first batch on its enqueue-time hold. */
export function batchFileIds(fileIds: string[]): string[][] {
  const batches: string[][] = [];
  for (let i = 0; i < fileIds.length; i += QUEUE_USAGE_MAX_FILES) {
    batches.push(fileIds.slice(i, i + QUEUE_USAGE_MAX_FILES));
  }
  return batches;
}

/** Interrupt intent belongs to one generation, never to whichever terminal
 * event happens to occupy the shared pane slot next. The NEW_CONVO alias is
 * the one exception: after its first successful start, the terminal event
 * carries the resolved conversation id while migrating the NEW_CONVO queue. */
export function matchesInterruptArm(armed: DrainAfterAbort | false, end: RunEnd): boolean {
  if (armed === false || end.generationCreatedAt == null) {
    return false;
  }
  const sameConversation =
    armed.conversationId === end.conversationId ||
    (end.startedAsNewConvo === true && armed.conversationId === String(Constants.NEW_CONVO));
  return sameConversation && armed.generationCreatedAt === end.generationCreatedAt;
}

/** The interrupt intent with the one armed for this exact generation taken back, if it is. */
export function clearMatchingDrainAfterAbort(
  armed: DrainAfterAbort | false,
  conversationId: string,
  generationCreatedAt: number,
): DrainAfterAbort | false {
  return armed !== false &&
    armed.conversationId === conversationId &&
    armed.generationCreatedAt === generationCreatedAt
    ? false
    : armed;
}

/** A run end parked under its own conversation, carrying any interrupt intent
 *  armed for it so another run on the same pane can neither consume nor clear it. */
export function parkRunEnd(end: RunEnd, interruptArmed: boolean): RunEnd {
  return {
    ...end,
    ...((end.interruptArmed === true || interruptArmed) && { interruptArmed: true }),
  };
}

const consumesBoundary = (receipt: SettledQueuedTurnReceipt, generationCreatedAt?: number) =>
  receipt.status === 'admitted' &&
  receipt.boundaryConsumed !== true &&
  generationCreatedAt != null &&
  receipt.effectivePredecessorCreatedAt === generationCreatedAt;

/** Whether a server admission already consumed this terminal boundary, in which
 *  case a late client observation of the same end must not start a successor. */
export function isBoundaryAdmitted(
  receipts: SettledQueuedTurnReceipt[],
  generationCreatedAt?: number,
): boolean {
  return receipts.some((receipt) => consumesBoundary(receipt, generationCreatedAt));
}

/** Marks the first admission of this boundary consumed: kept (flagged) while its
 *  enqueue callback is still outstanding, dropped otherwise. */
export function consumeAdmittedBoundary(
  receipts: SettledQueuedTurnReceipt[],
  generationCreatedAt: number | undefined,
  pendingEnqueueIds: readonly string[],
): SettledQueuedTurnReceipt[] {
  let consumed = false;
  return receipts.flatMap((receipt) => {
    if (!consumed && consumesBoundary(receipt, generationCreatedAt)) {
      consumed = true;
      return pendingEnqueueIds.includes(receipt.clientRequestId)
        ? [{ ...receipt, boundaryConsumed: true }]
        : [];
    }
    return [receipt];
  });
}

/** A durably enqueued server row that has not settled: what the backend admits next. */
export const isAdmissibleQueuedTurn = (item: QueuedMessage): boolean =>
  item.server?.id != null &&
  item.clientRequestId != null &&
  (item.server.status === 'queued' || item.server.status === 'claimed');

/** Whether a stopped run's end sends this message: it was sent after the stop of that
 *  same run, so the stop cannot have been meant for it. */
export const isSentAfterStop = (item: QueuedMessage, end: RunEnd): boolean =>
  item.afterStop === true &&
  end.outcome === 'aborted' &&
  end.generationCreatedAt != null &&
  item.expectedPredecessorCreatedAt === end.generationCreatedAt;

/** Keeps what was queued before a stop for its sender once a later message goes past it: the end
 *  of that message must not send it. A server-owned row is held by the server. */
export function holdBeforeStop(queue: QueuedMessage[], end: RunEnd): QueuedMessage[] {
  const isLoose = (item: QueuedMessage) =>
    item.server == null &&
    item.heldFirstTurn == null &&
    item.needsExplicitSend !== true &&
    !isSentAfterStop(item, end);
  return queue.some(isLoose)
    ? queue.map((item) =>
        isLoose(item) ? { ...item, needsExplicitSend: true, heldByUser: true } : item,
      )
    : queue;
}

/** Whether a message sent after this stop goes past what was queued before it: one that still
 *  waits, or one the server has already started. */
export const isStopPassed = (
  end: RunEnd,
  queue: QueuedMessage[],
  receipts: SettledQueuedTurnReceipt[],
): boolean =>
  end.outcome === 'aborted' &&
  (queue.some((item) => isSentAfterStop(item, end)) ||
    receipts.some(
      (receipt) => receipt.afterStop === true && consumesBoundary(receipt, end.generationCreatedAt),
    ));

/**
 * Whether this row waits until an earlier row is settled by its sender. The server starts its
 * rows in order and does not go past one that failed, except with a message sent after the stop
 * that held it; an admission it cannot confirm holds every other server row. Likewise, a local
 * row does not overtake an earlier local row whose delivery is uncertain; server-owned rows
 * are ordered and admitted by the server.
 */
export function isQueuedTurnBlocked(queue: QueuedMessage[], item: QueuedMessage): boolean {
  const at = queue.indexOf(item);
  if (at < 0) {
    return false;
  }
  if (item.server == null) {
    return (
      item.needsExplicitSend !== true &&
      queue.some((row, index) => index < at && row.deliveryUncertain === true)
    );
  }
  if (!isAdmissibleQueuedTurn(item)) {
    return false;
  }
  return queue.some(({ server }, index) => {
    if (server?.id == null || index === at) {
      return false;
    }
    if (server.status === 'indeterminate') {
      return true;
    }
    return (
      index < at &&
      server.status === 'rejected' &&
      !(item.afterStop === true && server.errorCode === 'PREDECESSOR_ABORTED')
    );
  });
}

/**
 * The server-owned row the backend will admit behind a run that just
 * completed cleanly: the first durably enqueued row that has not settled,
 * unless a failed row ahead of it holds it back. A local row ahead of it never
 * stands in for the successor, as it cannot drain while the server owns the
 * boundary. An error leaves every chip in place, and so does a Stop, except the
 * messages sent after it.
 */
export function selectQueuedTurnReveal(end: RunEnd, queue: QueuedMessage[]): QueuedMessage | null {
  if (end.responseMessageId == null || end.generationCreatedAt == null) {
    return null;
  }
  return (
    queue.find(
      (item) =>
        isAdmissibleQueuedTurn(item) &&
        !isQueuedTurnBlocked(queue, item) &&
        (end.outcome === 'completed' || isSentAfterStop(item, end)),
    ) ?? null
  );
}

/** The row a run end sends, the rows left behind, and where the sent row sat,
 *  so a refused send can put it back in place. */
export type DrainPick = {
  next: QueuedMessage | null;
  remainder: QueuedMessage[];
  origin?: QueuedMessageOrigin;
};

/** The first row the drain may send, skipping rows that are spoken for
 *  (`isHeld`) rather than blocking the queue behind them. */
export function pickDrainable(
  queue: QueuedMessage[],
  isHeld: (item: QueuedMessage) => boolean,
): DrainPick {
  const nextIndex = queue.findIndex((item) => !isHeld(item));
  if (nextIndex < 0) {
    return { next: null, remainder: queue };
  }
  const next = queue[nextIndex];
  return {
    next,
    remainder: queue.filter((_, at) => at !== nextIndex),
    origin: {
      item: next,
      beforeIds: queue.slice(0, nextIndex).map((item) => item.id),
      afterIds: queue.slice(nextIndex + 1).map((item) => item.id),
    },
  };
}

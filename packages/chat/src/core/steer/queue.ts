import { endedWithoutSummary } from 'librechat-data-provider';
import type { Agents, TMessage } from 'librechat-data-provider';
import type { DetachedRun, QueuedMessage, RunEnd, StoppedRun } from './types';
import { hasStreamStartFailed } from '../regenerate';

/** Whether `messages` hold a server-confirmed user message for any id in `messageIds`
 *  (excluding a local unconfirmed turn carrying a `streamStartFailed` error or `${id}_` child). */
export function hasConfirmedQueuedMessage(
  messages: readonly TMessage[] | undefined,
  messageIds: readonly string[] | undefined,
): boolean {
  if (!messages?.length || !messageIds?.length) return false;
  return messageIds.some(
    (id) =>
      messages.some((m) => m.isCreatedByUser === true && m.messageId === id) &&
      !messages.some(
        (m) => m.parentMessageId === id && (hasStreamStartFailed(m) || m.messageId === `${id}_`),
      ),
  );
}

/** Drops delivery-uncertain queued rows whose sent turn is now confirmed in history or
 *  by a live/terminal generation. Returns `queue` unchanged when nothing matched. */
export function pruneConfirmedQueuedMessages(
  queue: QueuedMessage[],
  evidence: {
    messages?: readonly TMessage[];
    userMessageIds?: readonly (string | undefined)[];
    clientRequestIds?: readonly (string | undefined)[];
  },
): QueuedMessage[] {
  if (!queue.some((item) => item.deliveryUncertain === true)) return queue;
  const userIds = new Set(evidence.userMessageIds?.filter((id): id is string => Boolean(id)));
  const requestIds = new Set(evidence.clientRequestIds?.filter((id): id is string => Boolean(id)));
  const next = queue.filter(
    (item) =>
      item.deliveryUncertain !== true ||
      !(
        hasConfirmedQueuedMessage(evidence.messages, item.sentMessageIds) ||
        item.sentMessageIds?.some((id) => userIds.has(id)) ||
        (item.clientRequestId != null && requestIds.has(item.clientRequestId))
      ),
  );
  return next.length === queue.length ? queue : next;
}

export const compareQueuedMessages = (a: QueuedMessage, b: QueuedMessage): number =>
  Number(b.priority ?? false) - Number(a.priority ?? false) || a.createdAt - b.createdAt;

/** Places one new message without disturbing the order the user chose for
 *  rows already in the queue. */
export function insertQueuedMessage(
  queue: readonly QueuedMessage[],
  item: QueuedMessage,
): QueuedMessage[] {
  const index = queue.findIndex((queued) => compareQueuedMessages(item, queued) < 0);
  if (index < 0) {
    return [...queue, item];
  }
  return [...queue.slice(0, index), item, ...queue.slice(index)];
}

/** Merges independently ordered queue keys while preserving the relative
 *  order within each key, including any manual reordering. */
export function mergeQueuedMessages(
  first: readonly QueuedMessage[],
  second: readonly QueuedMessage[],
): QueuedMessage[] {
  const merged: QueuedMessage[] = [];
  let firstIndex = 0;
  let secondIndex = 0;

  while (firstIndex < first.length && secondIndex < second.length) {
    if (compareQueuedMessages(first[firstIndex], second[secondIndex]) <= 0) {
      merged.push(first[firstIndex]);
      firstIndex += 1;
    } else {
      merged.push(second[secondIndex]);
      secondIndex += 1;
    }
  }

  merged.push(...first.slice(firstIndex), ...second.slice(secondIndex));
  return merged;
}

/** Whether two terminal signals name the same run: the generation epoch when either carries one,
 *  else the moment the run ended. */
export function isSameRunEpoch(a: RunEnd | null, b: RunEnd): boolean {
  if (a == null || a.conversationId !== b.conversationId) {
    return false;
  }
  if (a.generationCreatedAt != null || b.generationCreatedAt != null) {
    return a.generationCreatedAt === b.generationCreatedAt;
  }
  return a.endedAt === b.endedAt;
}

/** Whether a Stop marker belongs to the run with this epoch. */
export function isStoppedRun(stopped: StoppedRun | null, generationCreatedAt: number): boolean {
  return stopped?.generationCreatedAt === generationCreatedAt;
}

/**
 * How a run ended whose connection gave up before it did, from a status that says nothing is
 * running any more. It completed only if the status says so of this very generation and its
 * stored rows are in hand; it was stopped if the status says that; anything else, including a
 * status that names another generation or none, is not known to have gone well, so what is
 * queued behind the run is left for the reader instead of being sent on a guess.
 */
export function resolveLostRunOutcome(
  status: { status?: string; createdAt?: number },
  generationCreatedAt: number,
  read: boolean,
): RunEnd['outcome'] {
  if (status.createdAt != null && status.createdAt !== generationCreatedAt) {
    return 'error';
  }
  if (status.status === 'complete' && read) {
    return 'completed';
  }
  return status.status === 'aborted' ? 'aborted' : 'error';
}

const writtenAt = (message: TMessage): number => {
  const stamp = message.updatedAt ?? message.createdAt;
  return stamp == null ? Number.NaN : Date.parse(stamp);
};

/**
 * The run end a detached run implies, read from persisted history: `completed` lets the queue
 * drain, while a stopped (`unfinished`) or failed response leaves the queue for a manual send, as
 * it would had the stream been attached. Only a response the server wrote at or after the run's
 * epoch can be its response, which rules out any row the run never touched. Returns `null` while
 * no such response is persisted, so nothing is drained on a guess.
 */
export function resolveDetachedRunEnd(
  conversationId: string,
  run: DetachedRun,
  messages: TMessage[] | undefined,
  terminal?: Agents.TerminalOutcome,
): RunEnd | null {
  const epoch = run.generationCreatedAt;
  // A detached first start can miss the frame naming the server's user message.
  const confirmedReply = run.confirmedResponseMessageId;
  const userMessageId = confirmedReply
    ? messages?.find((row) => row.messageId === confirmedReply && row.isCreatedByUser === false)
        ?.parentMessageId
    : run.userMessageId;
  if (terminal != null) {
    if (
      (epoch != null && userMessageId != null && terminal.userMessageId !== userMessageId) ||
      (confirmedReply != null && terminal.responseMessageId !== confirmedReply) ||
      (epoch != null
        ? terminal.createdAt !== epoch
        : run.clientRequestId == null || run.clientRequestId !== terminal.clientRequestId) ||
      (run.clientRequestId != null &&
        terminal.clientRequestId != null &&
        run.clientRequestId !== terminal.clientRequestId)
    )
      return null;
    if (
      terminal.status === 'complete' &&
      !messages?.some(
        (row) =>
          row.messageId === terminal.responseMessageId &&
          row.parentMessageId === terminal.userMessageId &&
          row.isCreatedByUser === false,
      )
    )
      return null;
    return {
      detached: true,
      conversationId,
      generationCreatedAt: terminal.createdAt,
      endedAt: Date.now(),
      outcome: terminal.status === 'complete' ? 'completed' : terminal.status,
      ...(terminal.status === 'complete' && { responseMessageId: terminal.responseMessageId }),
    };
  }
  if (epoch == null || run.isRegenerate || !userMessageId) return null;
  const responses = (messages ?? []).filter(
    (message) =>
      message.isCreatedByUser === false &&
      message.parentMessageId === userMessageId &&
      writtenAt(message) >= epoch,
  );
  /** A fresh turn's placeholder is the user message id padded with `_`, which names no response;
   *  a real id is matched exactly first, since persisted ids may themselves end in `_`. */
  const exact = confirmedReply ?? run.responseMessageId;
  const unpadded = exact?.replace(/_+$/, '');
  const namesResponse = exact != null && unpadded !== userMessageId;
  let response: TMessage | undefined;
  if (namesResponse) {
    response =
      responses.find((message) => message.messageId === exact) ??
      responses.find((message) => message.messageId === unpadded);
  }
  if (response == null && !namesResponse && responses.length === 1) {
    response = responses[0];
  }
  if (response == null) {
    return null;
  }
  let outcome: RunEnd['outcome'] = 'completed';
  if (response.error) {
    outcome = 'error';
  } else if (response.unfinished === true || endedWithoutSummary(response.content)) {
    outcome = 'aborted';
  }
  return {
    detached: true,
    conversationId,
    outcome,
    endedAt: Date.now(),
    generationCreatedAt: epoch,
    ...(outcome === 'completed' && { responseMessageId: response.messageId }),
  };
}

import { atom } from 'jotai';
import { atomFamily, RESET } from 'jotai/utils';
import { Constants } from 'librechat-data-provider';
import type { Getter, PrimitiveAtom, WritableAtom } from 'jotai';
import type { Agents, TMessage } from 'librechat-data-provider';
import type { useStore } from 'jotai';
import type {
  RunEnd,
  StoppedRun,
  DetachedRun,
  QueuedMessage,
  DrainAfterAbort,
  SettledQueuedTurnReceipt,
} from '../../core/steer/types';
import type { Family } from './family';
import { isStoppedRun, mergeQueuedMessages, resolveDetachedRunEnd } from '../../core/steer/queue';

import { resumeRequestsAtom } from '../chat/resume';

/** A chat pane, keyed by its index (`0` for the main chat). */
type PaneKey = string | number;

/** Reads the oldest queued run end; writes append one, `null` consumes it, `RESET` clears all. */
type RunEndQueue = WritableAtom<RunEnd | null, [RunEnd | null | typeof RESET], void>;

/**
 * Per-conversation client-side queue of follow-up messages. Drained one per
 * run completion by `useQueueDrain` (each dequeued message starts a normal
 * turn whose own final event drains the next).
 */
export const queuedMessagesByConvoId: Family<QueuedMessage[]> = atomFamily(
  (_conversationId: string) => atom<QueuedMessage[]>([]),
);

/** First-turn rows awaiting the reply that names their conversation. */
const firstQueues = atom<ReadonlyMap<string, QueuedMessage[]>>(new Map());

const releaseHeldRow = ({ heldFirstTurn: _held, ...row }: QueuedMessage): QueuedMessage => row;

const staysInNewChat = (row: QueuedMessage): boolean =>
  row.heldFirstTurn != null || row.deliveryUncertain === true;

export function detachFirstQueue(
  store: QueueStore,
  request: string,
  conversationId?: string,
): boolean {
  const composer = queuedMessagesByConvoId(Constants.NEW_CONVO);
  const queue = store.get(composer);
  const rows = queue.filter((row) => !staysInNewChat(row));
  if (!rows.length) return false;
  store.set(composer, queue.filter(staysInNewChat));
  if (conversationId) {
    store.set(queuedMessagesByConvoId(conversationId), (current) =>
      mergeQueuedMessages(rows, current),
    );
  } else {
    store.set(firstQueues, (current) =>
      new Map(current).set(request, mergeQueuedMessages(rows, current.get(request) ?? [])),
    );
  }
  return true;
}

/** Rows held for a request that turns out to have started a chat belong to that chat. */
function moveHeldRows(store: QueueStore, request: string, conversationId: string): void {
  const composer = queuedMessagesByConvoId(Constants.NEW_CONVO);
  const queue = store.get(composer);
  const rows = queue.filter((row) => row.heldFirstTurn?.request === request);
  if (!rows.length) return;
  store.set(
    composer,
    queue.filter((row) => row.heldFirstTurn?.request !== request),
  );
  store.set(queuedMessagesByConvoId(conversationId), (current) =>
    mergeQueuedMessages(rows.map(releaseHeldRow), current),
  );
}

/**
 * Ends the wait of a first turn's rows: into the chat its request started, or with no chat to
 * name, back to the new composer for the user to send. Returns whether rows were waiting.
 */
export function settleFirstQueue(
  store: QueueStore,
  request: string,
  conversationId: string | null,
  replyId = '',
): boolean {
  const pending = store.get(firstQueues);
  const rows = pending.get(request);
  if (!rows) {
    if (conversationId != null) moveHeldRows(store, request, conversationId);
    return false;
  }
  const remaining = new Map(pending);
  remaining.delete(request);
  store.set(firstQueues, remaining);
  const target = queuedMessagesByConvoId(conversationId ?? Constants.NEW_CONVO);
  const recovered =
    conversationId == null
      ? rows.map((row) => ({
          ...row,
          needsExplicitSend: true,
          heldFirstTurn: { request, replyId },
        }))
      : rows;
  store.set(target, (current) => mergeQueuedMessages(recovered, current));
  return true;
}

/** A first send from the screen that still shows a failed turn retries it: the rows held for
 * that turn join the retry, so they follow the chat it creates. */
export function adoptFirstQueue(store: QueueStore, messages: TMessage[] | undefined): void {
  const composer = queuedMessagesByConvoId(Constants.NEW_CONVO);
  const queue = store.get(composer);
  const shown = new Set(messages?.map((message) => message.messageId));
  const isShown = (row: QueuedMessage) =>
    row.heldFirstTurn != null && shown.has(row.heldFirstTurn.replyId);
  if (!queue.some(isShown)) return;
  store.set(
    composer,
    queue.map((row) => (isShown(row) ? releaseHeldRow(row) : row)),
  );
}

/** Monotonic client knowledge of terminal server queue receipts. Admission
 * records preserve boundary multiplicity by request identity. Other terminal
 * records exist only while their original enqueue callback is outstanding. */
export const settledQueuedTurnReceiptsByConvoId: Family<SettledQueuedTurnReceipt[]> = atomFamily(
  (_conversationId: string) => atom<SettledQueuedTurnReceipt[]>([]),
);

/** Enqueue callbacks that can still race newer GET/cancellation evidence.
 * Entries retire as soon as that one callback settles. */
export const pendingQueuedTurnEnqueueIdsByConvoId: Family<string[]> = atomFamily(
  (_conversationId: string) => atom<string[]>([]),
);

/** Server `queuedTurnId`s being handed off to `POST /steer` (or already retired by its 202),
 * suppressed from receipt reconciliation so in-flight polls neither double-display nor collide
 * with leftover conversion. */
export const suppressedSteerQueuedTurnIdsByConvoId: Family<string[]> = atomFamily(
  (_conversationId: string) => atom<string[]>([]),
);

/** The oldest terminal epoch in a queue of them, behind the nullable one-shot API stream writers
 * use: writing a signal appends it, writing `null` consumes only the visible (oldest) one, and
 * `RESET` clears them all. */
const runEndQueue = (signals: PrimitiveAtom<RunEnd[]>): RunEndQueue =>
  atom(
    (get) => get(signals)[0] ?? null,
    (_get, set, value: RunEnd | null | typeof RESET) => {
      if (value === RESET) {
        set(signals, []);
        return;
      }
      if (value == null) {
        set(signals, (prev) => prev.slice(1));
        return;
      }
      set(signals, (prev) => [...prev, value]);
    },
  );

/** A pane can receive A's terminal frame after the user has navigated to and
 * started B. Keep each terminal epoch until the queue drain has either parked
 * or consumed it; a single replaceable slot loses A when B finishes first. */
const runEndsByIndex: Family<RunEnd[], PrimitiveAtom<RunEnd[]>, PaneKey> = atomFamily(
  (_index: string | number) => atom<RunEnd[]>([]),
);

/** One-shot run-termination signal for a pane, written by the SSE final/error handlers and
 * consumed by `useQueueDrain`. */
export const runEndByIndex: Family<RunEnd | null, RunEndQueue, PaneKey> = atomFamily(
  (index: string | number) => runEndQueue(runEndsByIndex(index)),
);

/** Foreign terminal epochs are moved off the shared pane immediately. This
 * per-conversation carrier is queued for the same reason as the pane carrier:
 * successive epochs cannot overwrite one another while the chat is hidden. */
const pendingRunEndsByConvoId: Family<RunEnd[]> = atomFamily((_conversationId: string) =>
  atom<RunEnd[]>([]),
);

export const pendingRunEndByConvoId: Family<RunEnd | null, RunEndQueue> = atomFamily(
  (conversationId: string) => runEndQueue(pendingRunEndsByConvoId(conversationId)),
);

/**
 * One-shot override armed by "interrupt & send": the next `aborted` run-end
 * for the exact conversation generation drains the queue exactly once (a
 * plain Stop press leaves queued chips for manual send). `false` remains the
 * clear value used by stream reconciliation paths.
 */
export const drainAfterAbortByIndex: Family<
  DrainAfterAbort | false,
  PrimitiveAtom<DrainAfterAbort | false>,
  PaneKey
> = atomFamily((_index: string | number) => atom<DrainAfterAbort | false>(false));

export const detachedRunByConvoId: Family<DetachedRun | null> = atomFamily(
  (_conversationId: string) => atom<DetachedRun | null>(null),
);

export const stopRequestedByConvoId: Family<StoppedRun | null> = atomFamily(
  (_conversationId: string) => atom<StoppedRun | null>(null),
);

/** Whether a detached run's end must be left for a manual send instead of read from history, which
 *  retires its marker: the user stopped it, and a stopped response persists like a completed one
 *  (a stopped compaction even settles with `unfinished: false`). */
export function isDetachedRunManual(
  get: Getter,
  conversationId: string,
  run: DetachedRun,
): boolean {
  return (
    run.generationCreatedAt != null &&
    isStoppedRun(get(stopRequestedByConvoId(conversationId)), run.generationCreatedAt)
  );
}

type QueueStore = ReturnType<typeof useStore>;

/** A late start or admission arrived after the pane may already have read inactive status. */
export function requestDetachedResume(store: QueueStore, conversationId: string): void {
  store.set(resumeRequestsAtom, (pending) =>
    pending.has(conversationId) ? pending : new Set([...pending, conversationId]),
  );
}

/**
 * A different run starting under the conversation owns its end from now on: an earlier run
 * someone stopped watching is superseded, and a Stop belonged to that earlier run. Attaching
 * again to the same generation keeps both, since that run's end is still owed and it was stopped.
 */
export function clearSupersededRunMarkers(
  store: QueueStore,
  conversationId: string,
  isSameGeneration: (generationCreatedAt: number) => boolean,
): void {
  const stopFamily = stopRequestedByConvoId(conversationId);
  const stopped = store.get(stopFamily);
  if (stopped != null && !isSameGeneration(stopped.generationCreatedAt)) {
    store.set(stopFamily, null);
  }
  const detachedFamily = detachedRunByConvoId(conversationId);
  const detached = store.get(detachedFamily);
  if (
    detached != null &&
    (detached.generationCreatedAt == null || !isSameGeneration(detached.generationCreatedAt))
  ) {
    store.set(detachedFamily, null);
  }
}

/**
 * A run's end reached the drain, so a marker left for the same run is settled and must not be
 * resolved a second time on a later visit.
 */
export function settleDetachedRun(
  store: QueueStore,
  end: Pick<RunEnd, 'conversationId' | 'generationCreatedAt'>,
): void {
  if (end.conversationId == null) {
    return;
  }
  const detachedFamily = detachedRunByConvoId(end.conversationId);
  const detached = store.get(detachedFamily);
  if (
    detached != null &&
    (end.generationCreatedAt == null || detached.generationCreatedAt === end.generationCreatedAt)
  ) {
    store.set(detachedFamily, null);
  }
}

/**
 * A run someone stopped watching has ended on the server, which deleted the job. Its stored
 * response tells how it ended; parking that end under its conversation lets the queue drain
 * send a follow-up queued during the run, as a followed run would have. A run the reader
 * stopped is retired instead, its queue left for a manual send. `messages` must be history
 * read after the run was known to be over: an earlier copy can hold the optimistic response,
 * which lacks the stored stop and error flags. While no response of the run is stored the
 * marker is kept, and the next visit tries again.
 */
export function parkDetachedRunEnd(
  store: QueueStore,
  conversationId: string,
  detachedRun: DetachedRun,
  messages: TMessage[] | undefined,
  terminal?: Agents.TerminalOutcome,
): void {
  const detachedFamily = detachedRunByConvoId(conversationId);
  if (store.get(detachedFamily) !== detachedRun) {
    return;
  }
  if (isDetachedRunManual(store.get, conversationId, detachedRun)) {
    store.set(detachedFamily, null);
    return;
  }
  const receipts = store.get(settledQueuedTurnReceiptsByConvoId(conversationId));
  let run = detachedRun;
  let epoch = run.generationCreatedAt;
  while (epoch != null) {
    const admitted = receipts.find(
      (receipt) => receipt.status === 'admitted' && receipt.effectivePredecessorCreatedAt === epoch,
    );
    const next = admitted?.generationCreatedAt;
    if (admitted == null || next == null || next <= epoch) break;
    const userMessageId =
      admitted.userMessageId ?? (terminal?.createdAt === next ? terminal.userMessageId : undefined);
    if (!userMessageId) return;
    run = {
      userMessageId,
      responseMessageId: admitted.responseMessageId,
      generationCreatedAt: next,
    };
    epoch = next;
  }
  if (isDetachedRunManual(store.get, conversationId, run)) {
    store.set(detachedFamily, null);
    return;
  }
  const end = resolveDetachedRunEnd(conversationId, run, messages, terminal);
  if (end == null) {
    return;
  }
  store.set(detachedFamily, null);
  store.set(pendingRunEndByConvoId(conversationId), end);
}

const clearFamily = <Param>(family: {
  getParams(): Iterable<Param>;
  remove(param: Param): void;
}) => {
  for (const param of [...family.getParams()]) {
    family.remove(param);
  }
};

/** Drops every per-key queue atom, so the next read of any key starts from its default. Isolates
 *  tests that share the default store. */
export function resetQueueFamilies(): void {
  clearFamily(queuedMessagesByConvoId);
  clearFamily(settledQueuedTurnReceiptsByConvoId);
  clearFamily(pendingQueuedTurnEnqueueIdsByConvoId);
  clearFamily(suppressedSteerQueuedTurnIdsByConvoId);
  clearFamily(pendingRunEndsByConvoId);
  clearFamily(pendingRunEndByConvoId);
  clearFamily(drainAfterAbortByIndex);
  clearFamily(runEndsByIndex);
  clearFamily(runEndByIndex);
  clearFamily(detachedRunByConvoId);
  clearFamily(stopRequestedByConvoId);
}

/** Clears every queued message, pending first-turn queue, and run-end marker from the given store
 *  and removes per-key family atoms so mounted and future readers both start clean. */
export function clearQueueState(store: QueueStore): void {
  store.set(firstQueues, new Map());
  for (const param of [...queuedMessagesByConvoId.getParams()]) {
    store.set(queuedMessagesByConvoId(param), []);
  }
  for (const param of [...settledQueuedTurnReceiptsByConvoId.getParams()]) {
    store.set(settledQueuedTurnReceiptsByConvoId(param), []);
  }
  for (const param of [...pendingQueuedTurnEnqueueIdsByConvoId.getParams()]) {
    store.set(pendingQueuedTurnEnqueueIdsByConvoId(param), []);
  }
  for (const param of [...suppressedSteerQueuedTurnIdsByConvoId.getParams()]) {
    store.set(suppressedSteerQueuedTurnIdsByConvoId(param), []);
  }
  for (const param of [...pendingRunEndsByConvoId.getParams()]) {
    store.set(pendingRunEndsByConvoId(param), []);
  }
  for (const param of [...drainAfterAbortByIndex.getParams()]) {
    store.set(drainAfterAbortByIndex(param), false);
  }
  for (const param of [...runEndsByIndex.getParams()]) {
    store.set(runEndsByIndex(param), []);
  }
  for (const param of [...detachedRunByConvoId.getParams()]) {
    store.set(detachedRunByConvoId(param), null);
  }
  for (const param of [...stopRequestedByConvoId.getParams()]) {
    store.set(stopRequestedByConvoId(param), null);
  }
  resetQueueFamilies();
}

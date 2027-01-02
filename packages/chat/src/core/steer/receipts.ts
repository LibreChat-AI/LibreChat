import { MAX_FILE_TEXT_PREVIEW_LENGTH, getPromotedSteerRequestId } from 'librechat-data-provider';
import type {
  TMessage,
  TAgentQueuedTurnReceipt,
  TAgentQueuedTurnFileRef,
} from 'librechat-data-provider';
import type { PendingSteer, QueuedMessage, SettledQueuedTurnReceipt } from './types';
import { hydrateFileDeliveryMetadata } from '../files';
import { heldSteerClientIds } from './chips';

type AgentQueuedTurnReceipt = TAgentQueuedTurnReceipt;

function compareQueuedMessages(a: QueuedMessage, b: QueuedMessage): number {
  const priority = Number(b.priority ?? false) - Number(a.priority ?? false);
  if (priority !== 0) {
    return priority;
  }
  const aServerOrder = a.server?.revision;
  const bServerOrder = b.server?.revision;
  if (aServerOrder != null && bServerOrder != null && aServerOrder !== bServerOrder) {
    return aServerOrder - bServerOrder;
  }
  if (a.server != null && b.server == null) {
    return -1;
  }
  if (a.server == null && b.server != null) {
    return 1;
  }
  return a.createdAt - b.createdAt;
}

function queuedTurnCreatedAt(receipt: AgentQueuedTurnReceipt): number {
  const createdAt = Date.parse(receipt.createdAt);
  return Number.isFinite(createdAt) ? createdAt : 0;
}

export type QueuedTurnReceiptSource = 'snapshot' | 'enqueue' | 'direct';

function isAdmissionIndeterminateReceipt(receipt: AgentQueuedTurnReceipt): boolean {
  return (
    receipt.failure?.code === 'ADMISSION_INDETERMINATE' &&
    (receipt.status === 'claimed' || receipt.status === 'dead')
  );
}

function settledEvidenceForReceipt(
  receipt: AgentQueuedTurnReceipt,
): SettledQueuedTurnReceipt | undefined {
  if (
    receipt.status === 'admitted' &&
    (receipt.effectivePredecessorCreatedAt != null || receipt.rootPredecessor === true)
  ) {
    return {
      clientRequestId: receipt.clientRequestId,
      status: 'admitted',
      ...(receipt.generationCreatedAt != null && {
        generationCreatedAt: receipt.generationCreatedAt,
      }),
      ...(receipt.userMessageId && { userMessageId: receipt.userMessageId }),
      ...(receipt.responseMessageId && { responseMessageId: receipt.responseMessageId }),
      ...(receipt.effectivePredecessorCreatedAt != null && {
        effectivePredecessorCreatedAt: receipt.effectivePredecessorCreatedAt,
      }),
      ...(receipt.rootPredecessor === true && { rootPredecessor: true }),
      ...(receipt.afterStop === true && { afterStop: true }),
    };
  }
  if (receipt.status === 'admitted') {
    return {
      clientRequestId: receipt.clientRequestId,
      status: 'admitted_pending_boundary',
    };
  }
  if (isAdmissionIndeterminateReceipt(receipt)) {
    return { clientRequestId: receipt.clientRequestId, status: 'indeterminate' };
  }
  if (receipt.status === 'cancelled') {
    return { clientRequestId: receipt.clientRequestId, status: 'cancelled' };
  }
  if (receipt.status === 'dead') {
    return { clientRequestId: receipt.clientRequestId, status: 'dead' };
  }
  return undefined;
}

/** Client receipt knowledge is a monotonic evidence lattice. Enqueue is the
 * only source that can carry a pre-scheduling snapshot, so it never weakens
 * evidence already observed by GET/direct settlement. Indeterminate evidence
 * can advance only through a later authoritative terminal observation. */
export function mergeSettledQueuedTurnEvidence(
  existing: SettledQueuedTurnReceipt | undefined,
  receipt: AgentQueuedTurnReceipt,
  source: QueuedTurnReceiptSource,
): SettledQueuedTurnReceipt | undefined {
  const incoming = settledEvidenceForReceipt(receipt);
  if (existing == null) {
    return incoming;
  }
  if (existing.status === 'admitted_pending_boundary' && incoming?.status === 'admitted') {
    return incoming;
  }
  if (
    existing.status === 'indeterminate' &&
    source !== 'enqueue' &&
    incoming != null &&
    incoming.status !== 'indeterminate'
  ) {
    return incoming;
  }
  return existing;
}

export function toQueuedTurnFileRefs(
  files: TMessage['files'],
): TAgentQueuedTurnFileRef[] | undefined {
  const refs = (files ?? []).flatMap((file): TAgentQueuedTurnFileRef[] => {
    if (typeof file.file_id !== 'string' || file.file_id.length === 0) {
      return [];
    }
    return [
      {
        file_id: file.file_id,
        ...(file.type != null && { type: file.type }),
        ...(file.filepath != null && { filepath: file.filepath }),
        ...(file.filename != null && { filename: file.filename }),
        ...(file.llmDeliveryPath != null && { llmDeliveryPath: file.llmDeliveryPath }),
        ...(file.textPreview != null && {
          textPreview: file.textPreview.slice(0, MAX_FILE_TEXT_PREVIEW_LENGTH),
        }),
        ...(file.height != null && { height: file.height }),
        ...(file.width != null && { width: file.width }),
        ...(file.bytes != null && { bytes: file.bytes }),
      },
    ];
  });
  return refs.length > 0 ? refs : undefined;
}

export function reconcileServerQueuedTurns(
  previous: QueuedMessage[],
  receipts: AgentQueuedTurnReceipt[],
  settledByRequestId: ReadonlyMap<string, SettledQueuedTurnReceipt>,
  authoritativeSnapshot = true,
  storedFiles?: Parameters<typeof hydrateFileDeliveryMetadata>[2],
): QueuedMessage[] {
  const previousByClientRequestId = new Map(
    previous.flatMap((item) =>
      item.clientRequestId != null ? [[item.clientRequestId, item] as const] : [],
    ),
  );
  const observedClientRequestIds = new Set(receipts.map((receipt) => receipt.clientRequestId));
  const projected = receipts.flatMap((receipt): QueuedMessage[] => {
    const settled = settledByRequestId.get(receipt.clientRequestId);
    const admissionIndeterminate = isAdmissionIndeterminateReceipt(receipt);
    if (settled?.status === 'admitted' || settled?.status === 'cancelled') {
      return [];
    }
    const optimistic = previousByClientRequestId.get(receipt.clientRequestId);
    if (
      (settled?.status === 'dead' ||
        settled?.status === 'admitted_pending_boundary' ||
        (settled?.status === 'indeterminate' && !admissionIndeterminate)) &&
      receipt.status !== 'dead' &&
      receipt.status !== 'admitted'
    ) {
      return optimistic == null ? [] : [optimistic];
    }
    const boundaryPending = receipt.status === 'admitted';
    let status: NonNullable<QueuedMessage['server']>['status'] = 'rejected';
    if (admissionIndeterminate) {
      status = 'indeterminate';
    } else if (boundaryPending) {
      status = 'uncertain';
    } else if (receipt.status === 'queued' || receipt.status === 'claimed') {
      status = receipt.status;
    }
    const files = hydrateFileDeliveryMetadata(receipt.files, optimistic?.files, storedFiles);
    const keepRefusal =
      optimistic?.refusal != null &&
      optimistic.server?.status === status &&
      optimistic.server.errorCode === receipt.failure?.code &&
      optimistic.server.errorMessage === receipt.failure?.message;
    return [
      {
        id: optimistic?.id ?? receipt.clientRequestId,
        text: receipt.text,
        createdAt: queuedTurnCreatedAt(receipt),
        clientRequestId: receipt.clientRequestId,
        parentMessageId: receipt.parentMessageId,
        ...(receipt.expectedPredecessorCreatedAt != null && {
          expectedPredecessorCreatedAt: receipt.expectedPredecessorCreatedAt,
        }),
        ...(receipt.afterStop === true && { afterStop: true }),
        ...(files != null && files.length > 0 && { files }),
        ...(receipt.quotes != null && receipt.quotes.length > 0 && { quotes: receipt.quotes }),
        ...(receipt.manualSkills != null &&
          receipt.manualSkills.length > 0 && {
            manualSkills: receipt.manualSkills,
          }),
        ...(receipt.reasoningOverride != null && {
          reasoningOverride: receipt.reasoningOverride,
        }),
        ...(receipt.priority === true && { priority: true }),
        ...(keepRefusal && { refusal: optimistic.refusal }),
        server: {
          id: receipt.queuedTurnId,
          status,
          revision: receipt.revision,
          ...(receipt.waiting === true && { waiting: true }),
          ...(boundaryPending && {
            uncertainSince: optimistic?.server?.uncertainSince ?? Date.now(),
          }),
          ...(receipt.position != null && { position: receipt.position }),
          ...(receipt.failure?.code != null && { errorCode: receipt.failure.code }),
          ...(receipt.failure?.message != null && { errorMessage: receipt.failure.message }),
        },
      },
    ];
  });
  const retained = previous.filter((item) => {
    if (item.server == null) {
      return true;
    }
    const settled =
      item.clientRequestId == null ? undefined : settledByRequestId.get(item.clientRequestId);
    if (settled?.status === 'admitted' || settled?.status === 'cancelled') {
      return false;
    }
    if (settled?.status === 'dead' || settled?.status === 'admitted_pending_boundary') {
      return item.clientRequestId == null || !observedClientRequestIds.has(item.clientRequestId);
    }
    if (item.clientRequestId == null || observedClientRequestIds.has(item.clientRequestId)) {
      return false;
    }
    if (!authoritativeSnapshot) {
      return true;
    }
    return (
      item.server.status === 'sending' ||
      item.server.status === 'uncertain' ||
      item.server.status === 'indeterminate' ||
      item.server.status === 'rejected'
    );
  });
  return [...retained, ...projected].sort(compareQueuedMessages);
}

/** The receipt list answers for at most this many request ids. */
const QUEUED_TURN_LOOKUP_LIMIT = 100;

/**
 * The request ids a pane asks the receipt list about. Besides its server rows,
 * the pane asks about every steer it still holds a local copy of, because the
 * server may have promoted one to a turn this pane never heard of (it missed
 * FINAL). Held steers come first under the limit: an active server row is
 * listed whether or not it is asked for, while a promoted turn that already
 * ran is found only by name.
 */
export function queuedTurnLookupIds(
  chips: readonly PendingSteer[],
  queue: readonly QueuedMessage[],
): string[] {
  return Array.from(
    new Set([
      ...heldSteerClientIds(chips, queue).map(getPromotedSteerRequestId),
      ...queue.flatMap((item) =>
        item.server != null && item.clientRequestId != null ? [item.clientRequestId] : [],
      ),
    ]),
  ).slice(0, QUEUED_TURN_LOOKUP_LIMIT);
}

/** Whether a promoted turn still answers for its steer's words, so no local
 * copy of them may send. A live or admitted turn does. A cancelled one handed
 * the words back. A dead one does only if it held them when it stopped: it was
 * proven their sole owner, or its admission is indeterminate and may still
 * settle as admitted. A turn that died before owning the words (its hand-off
 * was never confirmed) leaves them to whichever surface still has them. */
function claimsPromotedSteer(receipt: AgentQueuedTurnReceipt): boolean {
  if (receipt.steer == null || receipt.status === 'cancelled') {
    return false;
  }
  if (receipt.status !== 'dead') {
    return true;
  }
  return receipt.steer.owned === true || receipt.failure?.code === 'ADMISSION_INDETERMINATE';
}

/** Every id (server and client) of the steers a durable promoted turn answers
 * for. A local chip or recovery row for any of them must retire instead of
 * sending again. */
export function ownedPromotedSteerIds(receipts: readonly AgentQueuedTurnReceipt[]): string[] {
  return receipts.flatMap((receipt) =>
    claimsPromotedSteer(receipt) && receipt.steer != null
      ? [receipt.steer.steerId, receipt.steer.clientSteerId]
      : [],
  );
}

/**
 * Whether the backend owes this conversation a run it will start itself.
 *
 * Wider than the receipt poll's own predicate in exactly one way: `admitted`. The receipt poll
 * stops there because there is nothing left to wait for, but for a pane that is not attached,
 * `admitted` is the strongest evidence it will get that a run exists, and the receipt is dropped
 * from the projection almost immediately after (the chip goes, so its id leaves the known set).
 * Anyone deciding whether to keep listening for that run must count it.
 */
export function isQueuedTurnSuccessorOwed(receipts: unknown): boolean {
  return (
    Array.isArray(receipts) &&
    receipts.some(
      (item: AgentQueuedTurnReceipt) =>
        item.status === 'queued' ||
        item.status === 'admitted' ||
        (item.status === 'claimed' && item.failure?.code !== 'ADMISSION_INDETERMINATE'),
    )
  );
}

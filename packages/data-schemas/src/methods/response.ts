import { isDeepStrictEqual } from 'node:util';
import type {
  ResponseOwner,
  StoredResponseRecord,
  StoredResponseStatus,
  ResponseReviewCheckpoint,
  ResponseResumeIntent,
  ResponseTerminalReceipt,
} from '~/models/response';
import type { FixedScheduleWrites } from './fixedSchedule';
import type { PublishedTurn } from './responsePublication';
import type { ResponseTurnWrites } from './responseTurn';
import {
  alignResponses,
  joinResponseScope,
  responseScopeKeys,
  responseOwnerScope,
  responseOwnerFilter,
  isResponseScopeClosed,
  readResponseScopes,
  initializeResponseScopes,
} from './responseScope';
import { createStoredResponseModel, A2A_TASK_PREFIX } from '~/models/response';
import { getTenantId, SYSTEM_TENANT_ID } from '~/config/tenantContext';
import { createResponseScopeModel } from '~/models/responseScope';
import { publishResponseTurn } from './responsePublication';
import { activeExpirationFilter } from '~/utils/retention';
import { fixedScheduleClaim } from './fixedSchedule';
import { createIndexGate } from '~/utils/gate';

export type {
  ResponseOwner,
  StoredResponseRecord,
  StoredResponseStatus,
  ResponseReviewCheckpoint,
  ResponseHandoff,
  ResponseResumeIntent,
  ResponseTerminalReceipt,
} from '~/models/response';

/** Who reads a response, with its conversation where the reader knows it. */
export type ResponseReader = ResponseOwner & { conversationId?: string };

export interface ResponseReservation extends ResponseOwner {
  /** A successful reservation durably accepts publication work. */
  dispatch?: boolean;
  expiredAt?: Date;
  isTemporary?: boolean;
  responseId: string;
  requestKey: string;
  fingerprint: string;
  agentId: string;
  sourceKeyId?: string;
  sourceKeyBound?: true;
  requestJSON: string;
  conversationId: string;
  parentMessageId: string;
  ownBranch?: true;
}

export type ResponseReservationResult =
  | { ok: true; record: StoredResponseRecord; replayed: boolean }
  | { ok: false; code: 'idempotency_conflict' | 'response_unavailable' };

export type ResponseMutationResult =
  | { ok: true; record: StoredResponseRecord }
  | { ok: false; code: 'response_conflict' };

/** Internal drain identity only; expired requests, answers and decisions are never returned.
 * Stored rows include immutable request binding; older retained job identities may omit it. */
export type ResponseCleanupIdentity = Pick<
  StoredResponseRecord,
  | 'userId'
  | 'tenantId'
  | 'responseId'
  | 'agentId'
  | 'conversationId'
  | 'generationCreatedAt'
  | 'expiredAt'
> &
  Partial<Pick<StoredResponseRecord, 'requestKey' | 'sourceKeyId' | 'parentMessageId'>> & {
    /** Cleanup authority only; never permission to read output or execute a provider. */
    retirement?: 'owner_deleted' | 'conversation_deleted' | 'expired';
    checkpointNamespace?: string;
    checkpointConfigJSON?: string;
    requiresCheckpointCleanup?: boolean;
  };

export interface ResponseResumeReservation
  extends Omit<ResponseResumeIntent, 'state' | 'reservedAt' | 'admittedAt'> {
  generationCreatedAt: number;
  /** The process holding the paused run, which alone can go on with it. */
  processId?: string;
}

/** Replays are receipts, not permission to enqueue or execute terminal/cancelled runs. */
export type ResponseResumeResult =
  | { ok: true; record: StoredResponseRecord; replayed: boolean }
  | { ok: false; code: 'resume_conflict' };

/** Canonical execution writes are independent of polling's projection revision. */
export interface ResponseExecutionGuard extends ResponseStopGuard {
  execution: Pick<
    StoredResponseRecord,
    'agentId' | 'sourceKeyId' | 'conversationId' | 'generationCreatedAt' | 'review' | 'resume'
  >;
}

/** For an ending that must give way to its owner's Stop, which leaves the revision as it is. */
export interface ResponseStopGuard {
  unstopped?: boolean;
}

function stopFilter({ unstopped }: ResponseStopGuard): Record<string, unknown> {
  return unstopped ? { cancellationRequestedAt: { $exists: false } } : {};
}

function responseReviewFilter(
  review: ResponseReviewCheckpoint | undefined,
): Record<string, unknown> {
  const filter: Record<string, unknown> = {};
  if (review) {
    const fields: Record<
      keyof ResponseReviewCheckpoint,
      ResponseReviewCheckpoint[keyof ResponseReviewCheckpoint]
    > = {
      actionId: review.actionId,
      providerExecutionId: review.providerExecutionId,
      expiresAt: review.expiresAt,
      partialResponseJSON: review.partialResponseJSON,
      projectionJSON: review.projectionJSON,
      stoppedTurnJSON: review.stoppedTurnJSON,
      channelHandoffs: review.channelHandoffs,
      visibleOutputTokens: review.visibleOutputTokens,
      pendingActionJSON: review.pendingActionJSON,
      checkpointConfigJSON: review.checkpointConfigJSON,
      checkpointId: review.checkpointId,
      checkpointNs: review.checkpointNs,
    };
    for (const [key, value] of Object.entries(fields))
      filter[`review.${key}`] = value ?? { $exists: false };
  } else filter.review = { $exists: false };
  return filter;
}

function responseExecutionFilter(guard: ResponseExecutionGuard) {
  const { execution } = guard;
  const filter: Record<string, unknown> = {
    agentId: execution.agentId,
    sourceKeyId: execution.sourceKeyId ?? { $exists: false },
    conversationId: execution.conversationId,
    generationCreatedAt: execution.generationCreatedAt,
    ...responseReviewFilter(execution.review),
    ...stopFilter(guard),
  };
  const resume = execution.resume;
  if (resume) {
    const fields: Record<
      keyof ResponseResumeIntent,
      ResponseResumeIntent[keyof ResponseResumeIntent]
    > = {
      intentId: resume.intentId,
      actionId: resume.actionId,
      previousProviderExecutionId: resume.previousProviderExecutionId,
      providerExecutionId: resume.providerExecutionId,
      fingerprint: resume.fingerprint,
      resolutionJSON: resume.resolutionJSON,
      decisionJSON: resume.decisionJSON,
      state: resume.state,
      reservedAt: resume.reservedAt,
      admittedAt: resume.admittedAt,
    };
    for (const [key, value] of Object.entries(fields))
      filter[`resume.${key}`] = value ?? { $exists: false };
  } else filter.resume = { $exists: false };
  return filter;
}

export interface ResponseStorage {
  prepareTerminal(
    owner: ResponseOwner,
    responseId: string,
    guard: ResponseExecutionGuard,
    receipt: ResponseTerminalReceipt,
  ): Promise<ResponseMutationResult>;
  stageTerminal(
    owner: ResponseOwner,
    responseId: string,
    guard: ResponseExecutionGuard,
    receipt: ResponseTerminalReceipt,
    promotion?: { receipt: ResponseTerminalReceipt; cancellationRequestedAt?: number },
  ): Promise<ResponseMutationResult>;
  finishTerminal(
    owner: ResponseOwner,
    responseId: string,
    revision: number,
    receipt: ResponseTerminalReceipt,
    writes?: ResponseTurnWrites,
  ): Promise<ResponseMutationResult>;
  publishReview(
    owner: ResponseOwner,
    responseId: string,
    guard: ResponseExecutionGuard,
    generationCreatedAt: number,
    review: ResponseReviewCheckpoint,
    responseJSON: string,
  ): Promise<ResponseMutationResult>;
  reserveResume(
    owner: ResponseOwner,
    responseId: string,
    input: ResponseResumeReservation,
    now: number,
  ): Promise<ResponseResumeResult>;
  admitResume(
    owner: ResponseOwner,
    responseId: string,
    intentId: string,
    generationCreatedAt: number,
    providerExecutionId: string,
    responseJSON: string,
    now: number,
    /** The process that goes on with the run. */
    processId?: string,
  ): Promise<ResponseMutationResult>;
  reserve(input: ResponseReservation): Promise<ResponseReservationResult>;
  /** Repeats the last step of a reservation that stopped before it. False when the conversation or
   * account was deleted or has expired: the row, which no worker ever received, is removed. */
  confirmReservation(owner: ResponseOwner, responseId: string): Promise<boolean>;
  /** SYSTEM metadata scan only; request/answer/key material never crosses this boundary. */
  listPendingDispatches(
    cursor: string | undefined,
    limit: number,
    includeResume: boolean,
  ): Promise<{
    responses: Array<ResponseOwner & { responseId: string }>;
    next?: string;
  }>;
  /** SYSTEM metadata scan only: results that a stopped server left between staging and chat. */
  listPendingTerminals(
    cursor: string | undefined,
    limit: number,
    before: Date,
  ): Promise<{
    responses: Array<ResponseOwner & { responseId: string }>;
    next?: string;
  }>;
  /** SYSTEM metadata scan only: pauses whose deadline passed at `before` without a decision. */
  listExpiredReviews(
    cursor: string | undefined,
    limit: number,
    before: number,
  ): Promise<{
    responses: Array<ResponseOwner & { responseId: string }>;
    next?: string;
  }>;
  /** SYSTEM metadata scan only: responses with a run that `processId` was executing. */
  listProcessResponses(
    processId: string,
    cursor: string | undefined,
    limit: number,
  ): Promise<{
    responses: Array<ResponseOwner & { responseId: string }>;
    next?: string;
  }>;
  /** Scope-fenced acknowledgement of one exact source intent, independent of execution revision. */
  settleDispatch(
    owner: ResponseOwner,
    responseId: string,
    token: { kind: 'create' | 'resume'; id: string },
  ): Promise<boolean>;
  /** An owner that names the conversation, as a stored response does, saves a round trip. */
  read(owner: ResponseReader, responseId: string): Promise<StoredResponseRecord | null>;
  /** Only how far it is, and when that was written. */
  readState(
    owner: ResponseOwner,
    responseId: string,
  ): Promise<Pick<StoredResponseRecord, 'status' | 'updatedAt'> | null>;
  readCleanupIdentity(
    owner: ResponseOwner,
    responseId: string,
    retained?: ResponseCleanupIdentity,
  ): Promise<ResponseCleanupIdentity | null>;
  attachDelivery(
    owner: ResponseOwner,
    responseId: string,
    deliveryKey: string,
  ): Promise<ResponseMutationResult>;
  publish(
    owner: ResponseOwner,
    responseId: string,
    revision: number,
    update: {
      status: StoredResponseStatus;
      responseJSON: string;
      generationCreatedAt?: number;
      processId?: string;
    },
    guard?: ResponseStopGuard,
  ): Promise<ResponseMutationResult>;
  /** Publish an explicitly stopped, unreviewed generation only after its runtime is proven gone. */
  cancelOrphan(record: StoredResponseRecord, responseJSON: string): Promise<ResponseMutationResult>;
  requestCancellation(
    owner: ResponseOwner,
    responseId: string,
    now: number,
    options?: { unlessPrepared: boolean },
  ): Promise<StoredResponseRecord | null>;
}

const active: StoredResponseRecord['status'][] = ['queued', 'in_progress', 'requires_action'];
/** Accepted, but never handed to a worker: nothing else refers to such a row yet. */
const undelivered = {
  status: 'queued' as const,
  deliveryKey: { $exists: false },
  generationCreatedAt: { $exists: false },
};

export function sameResponseTerminalReceipt(
  a: ResponseTerminalReceipt,
  b: ResponseTerminalReceipt,
): boolean {
  const fields: Record<keyof ResponseTerminalReceipt, boolean> = {
    generationCreatedAt: a.generationCreatedAt === b.generationCreatedAt,
    providerExecutionId: a.providerExecutionId === b.providerExecutionId,
    ownerId: a.ownerId === b.ownerId,
    status: a.status === b.status,
    responseJSON: a.responseJSON === b.responseJSON,
    channelHandoffs: isDeepStrictEqual(a.channelHandoffs, b.channelHandoffs),
    turnJSON: a.turnJSON === b.turnJSON,
    checkpointNamespace: a.checkpointNamespace === b.checkpointNamespace,
    checkpointConfigJSON: a.checkpointConfigJSON === b.checkpointConfigJSON,
  };
  return Object.values(fields).every(Boolean);
}

function terminalReceipt(receipt: ResponseTerminalReceipt): ResponseTerminalReceipt {
  return {
    generationCreatedAt: receipt.generationCreatedAt,
    providerExecutionId: receipt.providerExecutionId,
    ...(receipt.ownerId == null ? {} : { ownerId: receipt.ownerId }),
    status: receipt.status,
    responseJSON: receipt.responseJSON,
    ...(receipt.channelHandoffs && { channelHandoffs: receipt.channelHandoffs }),
    ...(receipt.turnJSON == null ? {} : { turnJSON: receipt.turnJSON }),
    ...(receipt.checkpointNamespace == null
      ? {}
      : { checkpointNamespace: receipt.checkpointNamespace }),
    ...(receipt.checkpointConfigJSON == null
      ? {}
      : { checkpointConfigJSON: receipt.checkpointConfigJSON }),
  };
}

function terminalFilter(prefix: string, receipt: ResponseTerminalReceipt): Record<string, unknown> {
  const fields: Record<
    keyof ResponseTerminalReceipt,
    ResponseTerminalReceipt[keyof ResponseTerminalReceipt]
  > = {
    generationCreatedAt: receipt.generationCreatedAt,
    providerExecutionId: receipt.providerExecutionId,
    ownerId: receipt.ownerId,
    status: receipt.status,
    responseJSON: receipt.responseJSON,
    channelHandoffs: receipt.channelHandoffs,
    turnJSON: receipt.turnJSON,
    checkpointNamespace: receipt.checkpointNamespace,
    checkpointConfigJSON: receipt.checkpointConfigJSON,
  };
  return Object.fromEntries(
    Object.entries(fields).map(([key, value]) => [`${prefix}.${key}`, value ?? { $exists: false }]),
  );
}

/**
 * The execution that may end a response: the admitted segment, or before admission the paused one.
 * A decision also hands the run its next identity before that segment is admitted, so a stop
 * that arrives in between ends the response under it.
 */
function terminalProviderFilter(receipt: ResponseTerminalReceipt) {
  return {
    $or: [
      {
        'resume.state': 'admitted' as const,
        'resume.providerExecutionId': receipt.providerExecutionId,
      },
      {
        'resume.state': 'reserved' as const,
        'resume.providerExecutionId': receipt.providerExecutionId,
      },
      {
        'resume.state': { $ne: 'admitted' as const },
        'review.providerExecutionId': receipt.providerExecutionId,
      },
      { review: { $exists: false }, resume: { $exists: false } },
    ],
  };
}

/** Authorization precedes this storage boundary; every read/write remains owner- and tenant-scoped. */
export function createResponseStorage(
  mongoose: typeof import('mongoose'),
  options?: FixedScheduleWrites & { getMCPAppMessageBudget?: () => Promise<number | undefined> },
): ResponseStorage {
  const model = createStoredResponseModel(mongoose);
  const ensureIndexes = createIndexGate(() => model);
  const scope = (owner: ResponseOwner) => ({
    ...responseOwnerScope(owner),
    $and: [activeExpirationFilter<StoredResponseRecord>()],
  });
  async function scanOwners(
    cursor: string | undefined,
    limit: number,
    pending: Record<string, unknown>,
  ) {
    if (getTenantId() !== SYSTEM_TENANT_ID)
      throw new Error('Response dispatch scan requires system context');
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000)
      throw new TypeError('Invalid response dispatch page size');
    if (cursor != null && !/^[a-f\d]{24}$/i.test(cursor))
      throw new TypeError('Invalid response dispatch cursor');
    await ensureIndexes();
    const rows = await model
      .find({
        ...(cursor ? { _id: { $gt: new mongoose.Types.ObjectId(cursor) } } : {}),
        $and: [activeExpirationFilter<StoredResponseRecord>()],
        ...pending,
      })
      .select('_id tenantId userId responseId')
      .sort({ _id: 1 })
      .limit(limit + 1)
      .lean();
    const page = rows.slice(0, limit);
    return {
      responses: page.map((row) => ({
        userId: row.userId,
        ...(row.tenantId ? { tenantId: row.tenantId } : {}),
        responseId: row.responseId,
      })),
      ...(rows.length > limit ? { next: String(page[page.length - 1]._id) } : {}),
    };
  }
  /** The response, unless its scope is closed. Both are looked up at once if the reader knows the
   * conversation; a response of another one is checked against its own. */
  async function whileOpen<T extends StoredResponseRecord>(
    { userId, tenantId, conversationId }: ResponseReader,
    found: Promise<T | null>,
  ): Promise<T | null> {
    const owner = { userId, tenantId };
    const [record, closed] = await Promise.all([
      found,
      conversationId != null && isResponseScopeClosed(mongoose, owner, conversationId),
    ]);
    if (!record) return null;
    if (record.conversationId === conversationId) return closed ? null : record;
    return (await isResponseScopeClosed(mongoose, owner, record.conversationId)) ? null : record;
  }
  /** The check every write of an accepted run makes first. The writes that follow only update:
   * a scope that closes in between hides the row from every reader and then sweeps it. */
  function readOpen(owner: ResponseReader, responseId: string) {
    return whileOpen(
      owner,
      model
        .findOne({ ...scope(owner), responseId })
        .read('primary')
        .lean()
        .exec(),
    );
  }
  /** Joins a run to its open conversation and aligns every response with the earliest deadline.
   * Raising the revision also stops a replacement of the conversation id that saw no response. */
  async function admit(owner: ResponseOwner, conversationId: string, deadline?: Date | null) {
    const [ownerKey, conversationKey] = responseScopeKeys(owner, conversationId);
    const conversation = await joinResponseScope(
      mongoose,
      conversationKey,
      { closed: false },
      deadline,
      (expiredAt) => alignResponses(mongoose, owner, conversationId, expiredAt),
    );
    if (!conversation) return null;
    const { expiredAt } = conversation;
    if (expiredAt && expiredAt.getTime() <= Date.now()) return null;
    const open = await createResponseScopeModel(mongoose)
      .exists({ _id: ownerKey, closed: false })
      .read('primary');
    return open ? { expiredAt } : null;
  }
  return {
    async prepareTerminal(owner, responseId, guard, receipt) {
      if (guard.execution.generationCreatedAt !== receipt.generationCreatedAt)
        return { ok: false, code: 'response_conflict' };
      const execution = responseExecutionFilter(guard);
      const preparedTerminal = terminalReceipt(receipt);
      const conflict = { ok: false, code: 'response_conflict' } as const;
      if (!(await readOpen(owner, responseId))) return conflict;
      const record = await model
        .findOneAndUpdate(
          {
            ...scope(owner),
            responseId,
            ...execution,
            status: { $in: active },
            preparedTerminal: { $exists: false },
            pendingTerminal: { $exists: false },
            ...terminalProviderFilter(receipt),
          },
          {
            $set: {
              preparedTerminal,
              ...(receipt.turnJSON != null ? { status: 'materializing' } : {}),
            },
            $inc: { revision: 1 },
          },
          { returnDocument: 'after', runValidators: true },
        )
        .lean();
      if (record) return { ok: true, record };
      const existing = await model.findOne({ ...scope(owner), responseId, ...execution }).lean();
      if (
        existing?.preparedTerminal &&
        (receipt.turnJSON != null
          ? existing.status === 'materializing'
          : active.includes(existing.status)) &&
        !existing.pendingTerminal &&
        sameResponseTerminalReceipt(existing.preparedTerminal, preparedTerminal)
      )
        return { ok: true, record: existing };
      return conflict;
    },
    async stageTerminal(owner, responseId, guard, receipt, promotion) {
      const prepared = promotion?.receipt;
      if (
        prepared &&
        (prepared.generationCreatedAt !== receipt.generationCreatedAt ||
          prepared.providerExecutionId !== receipt.providerExecutionId ||
          prepared.ownerId !== receipt.ownerId ||
          prepared.turnJSON !== receipt.turnJSON ||
          prepared.checkpointNamespace !== receipt.checkpointNamespace ||
          prepared.checkpointConfigJSON !== receipt.checkpointConfigJSON)
      )
        return { ok: false, code: 'response_conflict' };
      if (guard.execution.generationCreatedAt !== receipt.generationCreatedAt)
        return { ok: false, code: 'response_conflict' };
      const execution = responseExecutionFilter(guard);
      const pendingTerminal = terminalReceipt(receipt);
      const conflict = { ok: false, code: 'response_conflict' } as const;
      if (!(await readOpen(owner, responseId))) return conflict;
      const record = await model
        .findOneAndUpdate(
          {
            ...scope(owner),
            responseId,
            ...execution,
            generationCreatedAt: receipt.generationCreatedAt,
            status: promotion && receipt.turnJSON != null ? 'materializing' : { $in: active },
            pendingTerminal: { $exists: false },
            ...(promotion
              ? {
                  ...terminalFilter('preparedTerminal', promotion.receipt),
                  cancellationRequestedAt: promotion.cancellationRequestedAt ?? {
                    $exists: false,
                  },
                }
              : { preparedTerminal: { $exists: false } }),
            ...terminalProviderFilter(receipt),
          },
          {
            $set: {
              pendingTerminal,
              ...(receipt.turnJSON != null ? { status: 'materializing' } : {}),
            },
            $unset: { preparedTerminal: 1 },
            $inc: { revision: 1 },
          },
          { returnDocument: 'after', runValidators: true },
        )
        .lean();
      if (record) return { ok: true, record };
      const existing = await model.findOne({ ...scope(owner), responseId, ...execution }).lean();
      if (
        existing?.generationCreatedAt === receipt.generationCreatedAt &&
        existing.pendingTerminal &&
        (receipt.turnJSON != null
          ? existing.status === 'materializing'
          : active.includes(existing.status)) &&
        sameResponseTerminalReceipt(existing.pendingTerminal, pendingTerminal)
      )
        return { ok: true, record: existing };
      return conflict;
    },
    async finishTerminal(owner, responseId, revision, receipt, writes) {
      if (
        (receipt.turnJSON != null) !== (writes != null) ||
        (writes &&
          (writes.intentJSON !== receipt.turnJSON || writes.context.userId !== owner.userId))
      )
        throw new Error('Response canonical projection identity changed');
      const conflict = { ok: false, code: 'response_conflict' } as const;
      const waiting = async () => {
        const current = await readOpen(owner, responseId);
        return current &&
          current.revision === revision &&
          current.generationCreatedAt === receipt.generationCreatedAt &&
          (receipt.turnJSON != null
            ? current.status === 'materializing'
            : active.includes(current.status)) &&
          current.pendingTerminal &&
          sameResponseTerminalReceipt(current.pendingTerminal, receipt)
          ? current
          : null;
      };
      const current = await waiting();
      if (!current) return conflict;
      let turn: PublishedTurn | null = null;
      if (writes) {
        if (
          writes.conversation.conversationId !== current.conversationId ||
          writes.messages[writes.messages.length - 1]?.messageId !== current.responseId ||
          writes.messages.some((message) => message.conversationId !== current.conversationId)
        )
          throw new Error('Response canonical history identity changed');
        const budget = await options?.getMCPAppMessageBudget?.();
        turn = await publishResponseTurn(mongoose, {
          record: current,
          writes: {
            ...writes,
            context: {
              ...writes.context,
              ...(current.isTemporary === true ? { isTemporary: true } : {}),
              ...(current.expiredAt &&
              (!writes.context.expiredAt || current.expiredAt < writes.context.expiredAt)
                ? { expiredAt: current.expiredAt }
                : {}),
            },
          },
          getMCPAppMessageBudget: async () => budget,
          claimFixedScheduleWrite: fixedScheduleClaim(options),
          isCurrent: async () => (await waiting()) != null,
        });
        if (!turn) return conflict;
      }
      const record = await model
        .findOneAndUpdate(
          {
            ...scope(owner),
            responseId,
            revision,
            ...terminalFilter('pendingTerminal', receipt),
          },
          {
            $set: {
              status: receipt.status,
              responseJSON: receipt.responseJSON,
              ...(receipt.channelHandoffs && { channelHandoffs: receipt.channelHandoffs }),
            },
            $unset: { pendingTerminal: 1, preparedTerminal: 1 },
            $inc: { revision: 1 },
          },
          { returnDocument: 'after' },
        )
        .lean();
      if (!record) {
        await turn?.withdraw();
        return conflict;
      }
      await turn?.close(record);
      return { ok: true, record };
    },
    async publishReview(owner, responseId, guard, generationCreatedAt, review, responseJSON) {
      if (guard.execution.generationCreatedAt !== generationCreatedAt)
        return { ok: false, code: 'response_conflict' };
      const execution = responseExecutionFilter(guard);
      const receiptFilter = {
        ...scope(owner),
        responseId,
        generationCreatedAt,
        agentId: guard.execution.agentId,
        sourceKeyId: guard.execution.sourceKeyId ?? { $exists: false },
        conversationId: guard.execution.conversationId,
        ...responseReviewFilter(review),
        status: 'requires_action' as const,
        resume: { $exists: false },
        pendingTerminal: { $exists: false },
        preparedTerminal: { $exists: false },
        cancellationRequestedAt: { $exists: false },
      };
      if (
        guard.execution.review?.actionId === review.actionId &&
        guard.execution.review.providerExecutionId === review.providerExecutionId &&
        guard.execution.resume == null
      ) {
        const existing = await model.findOne(receiptFilter).lean();
        return existing ? { ok: true, record: existing } : { ok: false, code: 'response_conflict' };
      }
      const record = await model
        .findOneAndUpdate(
          {
            ...scope(owner),
            responseId,
            ...execution,
            generationCreatedAt,
            status: { $in: ['in_progress', 'requires_action'] },
            pendingTerminal: { $exists: false },
            preparedTerminal: { $exists: false },
            cancellationRequestedAt: { $exists: false },
            $or: [
              { review: { $exists: false }, resume: { $exists: false } },
              {
                'review.actionId': review.actionId,
                'review.providerExecutionId': review.providerExecutionId,
                resume: { $exists: false },
              },
              {
                'resume.state': 'admitted',
                'resume.providerExecutionId': review.providerExecutionId,
              },
            ],
          },
          {
            $set: {
              status: 'requires_action',
              review: {
                actionId: review.actionId,
                providerExecutionId: review.providerExecutionId,
                expiresAt: review.expiresAt,
                partialResponseJSON: review.partialResponseJSON,
                ...(review.projectionJSON == null ? {} : { projectionJSON: review.projectionJSON }),
                ...(review.stoppedTurnJSON == null
                  ? {}
                  : { stoppedTurnJSON: review.stoppedTurnJSON }),
                ...(review.channelHandoffs && { channelHandoffs: review.channelHandoffs }),
                ...(review.visibleOutputTokens == null
                  ? {}
                  : { visibleOutputTokens: review.visibleOutputTokens }),
                ...(review.pendingActionJSON == null
                  ? {}
                  : { pendingActionJSON: review.pendingActionJSON }),
                ...(review.checkpointConfigJSON == null
                  ? {}
                  : { checkpointConfigJSON: review.checkpointConfigJSON }),
                ...(review.checkpointId == null ? {} : { checkpointId: review.checkpointId }),
                ...(review.checkpointNs == null ? {} : { checkpointNs: review.checkpointNs }),
              },
              responseJSON,
            },
            // A pause waits for a person, not for the process that reached it.
            $unset: { resume: 1, processId: 1 },
            $inc: { revision: 1 },
          },
          { returnDocument: 'after', runValidators: true },
        )
        .lean();
      if (record) return { ok: true, record };
      if (!receiptFilter) return { ok: false, code: 'response_conflict' };
      const existing = await model.findOne(receiptFilter).lean();
      return existing ? { ok: true, record: existing } : { ok: false, code: 'response_conflict' };
    },
    async reserveResume(owner, responseId, input, now) {
      if (!Number.isFinite(now) || now <= 0) throw new TypeError('Invalid resume reservation time');
      if (input.providerExecutionId === input.previousProviderExecutionId)
        throw new TypeError('Resume requires a new provider execution identity');
      const record = await model
        .findOneAndUpdate(
          {
            ...scope(owner),
            responseId,
            generationCreatedAt: input.generationCreatedAt,
            status: 'requires_action',
            pendingTerminal: { $exists: false },
            preparedTerminal: { $exists: false },
            cancellationRequestedAt: { $exists: false },
            resume: { $exists: false },
            'review.actionId': input.actionId,
            'review.providerExecutionId': input.previousProviderExecutionId,
            'review.expiresAt': { $gt: now },
          },
          {
            $set: {
              resume: {
                intentId: input.intentId,
                actionId: input.actionId,
                previousProviderExecutionId: input.previousProviderExecutionId,
                providerExecutionId: input.providerExecutionId,
                fingerprint: input.fingerprint,
                resolutionJSON: input.resolutionJSON,
                ...(input.decisionJSON == null ? {} : { decisionJSON: input.decisionJSON }),
                state: 'reserved',
                reservedAt: now,
              },
              dispatchOutbox: { kind: 'resume', id: input.intentId, state: 'pending' },
              ...(input.processId && { processId: input.processId }),
            },
            $inc: { revision: 1 },
          },
          { returnDocument: 'after', runValidators: true },
        )
        .lean();
      if (record) return { ok: true, record, replayed: false };
      const existing = await model.findOne({ ...scope(owner), responseId }).lean();
      const intent = existing?.resume;
      if (
        existing?.generationCreatedAt === input.generationCreatedAt &&
        intent &&
        intent.actionId === input.actionId &&
        intent.previousProviderExecutionId === input.previousProviderExecutionId &&
        intent.fingerprint === input.fingerprint &&
        intent.resolutionJSON === input.resolutionJSON &&
        intent.decisionJSON === input.decisionJSON
      )
        return { ok: true, record: existing, replayed: true };
      return { ok: false, code: 'resume_conflict' };
    },
    async admitResume(
      owner,
      responseId,
      intentId,
      generationCreatedAt,
      providerExecutionId,
      responseJSON,
      now,
      processId,
    ) {
      if (!Number.isFinite(now) || now <= 0) throw new TypeError('Invalid resume admission time');
      const record = await model
        .findOneAndUpdate(
          {
            ...scope(owner),
            responseId,
            generationCreatedAt,
            status: 'requires_action',
            pendingTerminal: { $exists: false },
            preparedTerminal: { $exists: false },
            cancellationRequestedAt: { $exists: false },
            'resume.intentId': intentId,
            'resume.providerExecutionId': providerExecutionId,
            'resume.state': 'reserved',
          },
          {
            $set: {
              status: 'in_progress',
              responseJSON,
              'resume.state': 'admitted',
              'resume.admittedAt': now,
              ...(processId && { processId }),
            },
            ...(!processId && { $unset: { processId: 1 } }),
            $inc: { revision: 1 },
          },
          { returnDocument: 'after' },
        )
        .lean();
      if (record) return { ok: true, record };
      const existing = await model.findOne({ ...scope(owner), responseId }).lean();
      if (
        existing?.generationCreatedAt === generationCreatedAt &&
        existing.resume?.intentId === intentId &&
        existing.resume.providerExecutionId === providerExecutionId &&
        existing.resume.state === 'admitted'
      )
        return { ok: true, record: existing };
      return { ok: false, code: 'response_conflict' };
    },
    async reserve(input) {
      const { dispatch, ...reservationInput } = input;
      if (
        input.expiredAt != null &&
        (!(input.expiredAt instanceof Date) || !Number.isFinite(input.expiredAt.getTime()))
      )
        throw new TypeError('Invalid response expiration');
      await ensureIndexes();
      const filter = { ...scope(input), requestKey: input.requestKey };
      const find = () => model.findOne(filter).read('primary').lean();
      const replay = async (existing: StoredResponseRecord): Promise<ResponseReservationResult> => {
        const admitted = await admit(input, existing.conversationId, input.expiredAt);
        if (!admitted) return { ok: false, code: 'response_unavailable' };
        if (existing.fingerprint !== input.fingerprint)
          return { ok: false, code: 'idempotency_conflict' };
        const { expiredAt } = admitted;
        const shorter = expiredAt && (!existing.expiredAt || expiredAt < existing.expiredAt);
        return {
          ok: true,
          record: shorter ? { ...existing, expiredAt } : existing,
          replayed: true,
        };
      };
      const [prior, scopes] = await Promise.all([
        find(),
        readResponseScopes(mongoose, input, input.conversationId),
      ]);
      if (prior) {
        await initializeResponseScopes(mongoose, responseScopeKeys(input, prior.conversationId));
        return replay(prior);
      }
      await scopes.createMissing();
      if (scopes.closed) return { ok: false, code: 'response_unavailable' };
      // Add first, then check. An eraser closes a scope and then sweeps its rows, so either it
      // finds this row or `admit` finds the scope closed. The unique request key picks one winner.
      let record: StoredResponseRecord & { _id: unknown };
      try {
        const created = await model.create({
          ...reservationInput,
          ...(input.requestKey.startsWith(A2A_TASK_PREFIX) && { a2a: true }),
          ...(dispatch
            ? { dispatchOutbox: { kind: 'create', id: input.responseId, state: 'reserved' } }
            : {}),
          status: 'queued',
          revision: 0,
        });
        record = created.toObject();
      } catch (error) {
        if (!(error instanceof mongoose.mongo.MongoServerError) || error.code !== 11000)
          throw error;
        const existing = await find();
        if (existing) return replay(existing);
        const expired = await model
          .findOne({ ...responseOwnerFilter(input), requestKey: input.requestKey })
          .read('primary')
          .lean();
        if (!expired) throw error;
        // The scope keeps the deadline for the cleanup that follows when the row is gone.
        await admit(input, expired.conversationId, expired.expiredAt);
        return { ok: false, code: 'response_unavailable' };
      }
      const admitted = await admit(input, input.conversationId, input.expiredAt);
      if (!admitted) {
        await model.deleteOne({ _id: record._id, ...undelivered });
        return { ok: false, code: 'response_unavailable' };
      }
      return {
        ok: true,
        record: admitted.expiredAt ? { ...record, expiredAt: admitted.expiredAt } : record,
        replayed: false,
      };
    },
    async confirmReservation(owner, responseId) {
      const record = await model
        .findOne({ ...responseOwnerScope(owner), responseId, ...undelivered })
        .read('primary')
        .lean();
      if (!record || (await admit(owner, record.conversationId, record.expiredAt))) return true;
      await model.deleteOne({ _id: record._id, ...undelivered });
      return false;
    },
    async listPendingDispatches(cursor, limit, includeResume) {
      return scanOwners(cursor, limit, {
        'dispatchOutbox.state': { $in: ['reserved', 'pending'] },
        'dispatchOutbox.kind': { $in: includeResume ? ['create', 'resume'] : ['create'] },
      });
    },
    async listPendingTerminals(cursor, limit, before) {
      // A receipt without a chat turn keeps its active status. Use the same { status, _id } index.
      return scanOwners(cursor, limit, {
        status: { $in: [...active, 'materializing'] },
        $or: [{ pendingTerminal: { $exists: true } }, { preparedTerminal: { $exists: true } }],
        updatedAt: { $lte: before },
      });
    },
    async listExpiredReviews(cursor, limit, before) {
      // Only a pause waits in `requires_action`, so the `{ status, _id }` index leaves few rows.
      return scanOwners(cursor, limit, {
        status: 'requires_action',
        'review.expiresAt': { $lte: before },
        // The queue settles a decision that was saved in time.
        resume: { $exists: false },
      });
    },
    async listProcessResponses(processId, cursor, limit) {
      return scanOwners(cursor, limit, {
        processId,
        status: { $in: [...active, 'materializing'] },
      });
    },
    async settleDispatch(owner, responseId, token) {
      if (!token.id || !['create', 'resume'].includes(token.kind))
        throw new TypeError('Invalid response dispatch identity');
      const record = await readOpen(owner, responseId);
      const marker = record?.dispatchOutbox;
      if (
        !record ||
        !marker ||
        !['create', 'resume'].includes(marker.kind) ||
        !['reserved', 'pending', 'settled'].includes(marker.state)
      )
        return false;
      if (marker.kind !== token.kind || marker.id !== token.id) return false;
      // A consumed resume may pause again and clear its intent before enqueue acknowledgement.
      if (token.kind === 'create') {
        if (token.id !== record.responseId || record.resume?.state === 'reserved') return false;
      } else if (record.resume && record.resume.intentId !== token.id) return false;
      if (marker.state === 'settled') return true;
      const updated = await model.updateOne(
        {
          ...scope(owner),
          responseId,
          'dispatchOutbox.kind': token.kind,
          'dispatchOutbox.id': token.id,
          ...(token.kind === 'create'
            ? { 'resume.state': { $ne: 'reserved' } }
            : { 'resume.intentId': { $in: [null, token.id] } }),
        },
        { $set: { dispatchOutbox: { ...token, state: 'settled' } } },
      );
      return updated.matchedCount === 1;
    },
    read(owner, responseId) {
      return whileOpen(
        owner,
        model
          .findOne({ ...scope(owner), responseId })
          .lean()
          .exec(),
      );
    },
    async readState(owner, responseId) {
      return model
        .findOne({ ...scope(owner), responseId })
        .select('status updatedAt')
        .lean();
    },
    async readCleanupIdentity(owner, responseId, retained) {
      const readAnchors = (conversationId: string) =>
        createResponseScopeModel(mongoose)
          .find({ _id: { $in: responseScopeKeys(owner, conversationId) } })
          .select('closed expiredAt deadline')
          .lean()
          .exec();
      const readRecord = model
        .findOne({ ...responseOwnerScope(owner), responseId })
        .select(
          'userId tenantId responseId agentId conversationId requestKey sourceKeyId parentMessageId generationCreatedAt expiredAt pendingTerminal.checkpointNamespace pendingTerminal.checkpointConfigJSON preparedTerminal.checkpointNamespace preparedTerminal.checkpointConfigJSON review.checkpointConfigJSON review.providerExecutionId',
        )
        .lean()
        .exec();
      const [record, retainedAnchors] = await Promise.all([
        readRecord,
        retained && readAnchors(retained.conversationId),
      ]);
      // Retained data comes only from an internal job/receipt, never request input.
      // Validate it even when the row exists before using any fallback checkpoint fields.
      const retainedCandidate =
        retained &&
        retained.responseId === responseId &&
        retained.userId === owner.userId &&
        (retained.tenantId || undefined) === (owner.tenantId || undefined) &&
        (!record ||
          (retained.conversationId === record.conversationId &&
            retained.agentId === record.agentId &&
            (record.generationCreatedAt == null ||
              retained.generationCreatedAt === record.generationCreatedAt)))
          ? retained
          : undefined;
      const source = record ?? retainedCandidate;
      if (!source) return null;
      const now = new Date();
      const [ownerKey, conversationKey] = responseScopeKeys(owner, source.conversationId);
      // A scope closes before its rows go, so the scope that explains a missing row is read after it.
      const anchors =
        record && retainedAnchors && record.conversationId === retained?.conversationId
          ? retainedAnchors
          : await readAnchors(source.conversationId);
      const ownerAnchor = anchors.find((anchor) => anchor._id === ownerKey);
      const conversationAnchor = anchors.find((anchor) => anchor._id === conversationKey);
      // A noted deadline counts once the row is gone, even if the scope still has a later one.
      const noted = record ? undefined : conversationAnchor?.deadline;
      const admitted = conversationAnchor?.expiredAt;
      const scopeDeadline = noted && (!admitted || noted < admitted) ? noted : admitted;
      const expiredAt =
        scopeDeadline && (!source.expiredAt || scopeDeadline < source.expiredAt)
          ? scopeDeadline
          : source.expiredAt;
      let retirement: ResponseCleanupIdentity['retirement'];
      if (ownerAnchor?.closed) retirement = 'owner_deleted';
      else if (conversationAnchor?.closed) retirement = 'conversation_deleted';
      else if (expiredAt && expiredAt <= now) retirement = 'expired';
      // A retained deadline alone cannot prove why an authoritative row disappeared.
      if (
        !record &&
        !ownerAnchor?.closed &&
        !conversationAnchor?.closed &&
        !(scopeDeadline && scopeDeadline <= now)
      )
        return null;
      const matchingRetained =
        retainedCandidate &&
        (!record ||
          retainedCandidate.generationCreatedAt === record.generationCreatedAt ||
          (retirement && record.generationCreatedAt == null))
          ? retainedCandidate
          : undefined;
      // A staged checkpoint is one binding: never fill an incomplete terminal
      // binding with settings from a prior review or retained provider segment.
      const terminalCheckpoint = record?.pendingTerminal ?? record?.preparedTerminal;
      const hasTerminalCheckpoint =
        terminalCheckpoint?.checkpointNamespace != null ||
        terminalCheckpoint?.checkpointConfigJSON != null;
      const checkpointNamespace = hasTerminalCheckpoint
        ? terminalCheckpoint?.checkpointNamespace
        : matchingRetained?.checkpointNamespace;
      const checkpointConfigJSON = hasTerminalCheckpoint
        ? terminalCheckpoint?.checkpointConfigJSON
        : (record?.review?.checkpointConfigJSON ?? matchingRetained?.checkpointConfigJSON);
      const {
        userId,
        tenantId,
        responseId: id,
        agentId,
        conversationId,
        generationCreatedAt,
      } = source;
      return {
        userId,
        tenantId,
        responseId: id,
        agentId,
        conversationId,
        ...(source.requestKey == null ? {} : { requestKey: source.requestKey }),
        ...(source.sourceKeyId == null ? {} : { sourceKeyId: source.sourceKeyId }),
        ...(source.parentMessageId == null ? {} : { parentMessageId: source.parentMessageId }),
        generationCreatedAt:
          generationCreatedAt ?? (retirement ? matchingRetained?.generationCreatedAt : undefined),
        expiredAt,
        retirement,
        checkpointNamespace,
        checkpointConfigJSON,
        requiresCheckpointCleanup: Boolean(
          record?.review ||
            checkpointNamespace ||
            checkpointConfigJSON ||
            matchingRetained?.requiresCheckpointCleanup,
        ),
      };
    },
    async attachDelivery(owner, responseId, deliveryKey) {
      const filter = { ...scope(owner), responseId, status: { $in: active } };
      // The first delivery is for an admitted run, which any server may dispatch from now on.
      const record =
        (await model
          .findOneAndUpdate(
            { ...filter, deliveryKey: { $exists: false }, 'dispatchOutbox.state': 'reserved' },
            { $set: { deliveryKey, 'dispatchOutbox.state': 'pending' } },
            { returnDocument: 'after' },
          )
          .lean()) ??
        (await model
          .findOneAndUpdate(
            { ...filter, $or: [{ deliveryKey: { $exists: false } }, { deliveryKey }] },
            { $set: { deliveryKey } },
            { returnDocument: 'after' },
          )
          .lean());
      return record ? { ok: true, record } : { ok: false, code: 'response_conflict' };
    },
    async publish(owner, responseId, revision, update, guard = {}) {
      // This private phase can only be entered atomically with its terminal receipt.
      if (update.status === 'materializing') return { ok: false, code: 'response_conflict' };
      if (
        update.generationCreatedAt != null &&
        (!Number.isSafeInteger(update.generationCreatedAt) || update.generationCreatedAt <= 0)
      )
        throw new TypeError('Invalid response generation identity');
      let predecessors = active;
      if (update.status === 'queued') predecessors = ['queued'];
      if (update.status === 'in_progress') predecessors = ['queued', 'in_progress'];
      const record = await model
        .findOneAndUpdate(
          {
            ...scope(owner),
            responseId,
            revision,
            status: { $in: predecessors },
            pendingTerminal: { $exists: false },
            preparedTerminal: { $exists: false },
            ...stopFilter(guard),
            ...(update.status === 'in_progress'
              ? {
                  $and: [
                    activeExpirationFilter<StoredResponseRecord>(),
                    {
                      $or: [
                        { status: 'in_progress' },
                        { cancellationRequestedAt: { $exists: false } },
                      ],
                    },
                    ...(update.generationCreatedAt == null
                      ? [{ generationCreatedAt: { $gt: 0 } }]
                      : []),
                  ],
                }
              : {}),
            ...(update.generationCreatedAt == null
              ? {}
              : {
                  $or: [
                    { generationCreatedAt: { $exists: false } },
                    { generationCreatedAt: update.generationCreatedAt },
                  ],
                }),
          },
          { $set: update, $inc: { revision: 1 } },
          { returnDocument: 'after' },
        )
        .lean();
      return record ? { ok: true, record } : { ok: false, code: 'response_conflict' };
    },
    async cancelOrphan(expected, responseJSON) {
      const conflict = { ok: false, code: 'response_conflict' } as const;
      if (
        (expected.status !== 'in_progress' && expected.status !== 'queued') ||
        expected.generationCreatedAt == null ||
        expected.cancellationRequestedAt == null ||
        expected.review ||
        expected.resume ||
        expected.pendingTerminal ||
        expected.preparedTerminal
      )
        return conflict;
      if (!(await readOpen(expected, expected.responseId))) return conflict;
      const record = await model
        .findOneAndUpdate(
          {
            ...scope(expected),
            ...responseExecutionFilter({ execution: expected }),
            responseId: expected.responseId,
            requestKey: expected.requestKey,
            parentMessageId: expected.parentMessageId,
            revision: expected.revision,
            status: expected.status,
            cancellationRequestedAt: expected.cancellationRequestedAt,
            pendingTerminal: { $exists: false },
            preparedTerminal: { $exists: false },
          },
          { $set: { status: 'cancelled', responseJSON }, $inc: { revision: 1 } },
          { returnDocument: 'after' },
        )
        .lean();
      return record ? { ok: true, record } : conflict;
    },
    async requestCancellation(owner, responseId, now, options) {
      if (!Number.isFinite(now) || now <= 0) throw new TypeError('Invalid cancellation time');
      await model.updateOne(
        {
          ...scope(owner),
          responseId,
          status: { $in: [...active, 'materializing'] },
          cancellationRequestedAt: { $exists: false },
          pendingTerminal: { $exists: false },
          ...(options?.unlessPrepared && { preparedTerminal: { $exists: false } }),
        },
        { $set: { cancellationRequestedAt: now } },
      );
      return model.findOne({ ...scope(owner), responseId }).lean();
    },
  };
}

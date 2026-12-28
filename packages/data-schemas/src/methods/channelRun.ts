import { randomUUID } from 'node:crypto';
import {
  channelStorageConfigSchema,
  CHANNEL_PREVIEW_RENDERER,
  CHANNEL_DELIVERY_PARTS_HARD_MAX,
  CHANNEL_INBOUND_MAX_FILES,
  CHANNEL_INBOUND_MAX_TOTAL_BYTES,
} from 'librechat-data-provider';
import type {
  ChannelStorageConfig,
  ChannelRunFailureCode,
  ChannelRunFence,
  ChannelRunRefusal,
  ChannelRunSnapshot,
  ChannelDeliveryPlan,
  ChannelDeliveryReceipt,
  ChannelRunProgress,
  ChannelRunPreview,
  ChannelIngestedFile,
  ChannelSkippedFile,
} from 'librechat-data-provider';
import type { ChannelLaneScope, ChannelRunEnrollment } from './channelProtocol';
import type { ChannelRunRecord, ChannelLaneRecord } from '~/models/channelRun';
import type { ResponseOwner, StoredResponseRecord } from '~/models/response';
import type { SlackThreadRouteRecord } from '~/models/slackRoute';
import type { IMessage } from '~/types';
import {
  digest,
  laneKey,
  stopScopeKey,
  activeStates,
  assertReconciliation,
  assertDeliveryEvidence,
  snapshotPatch,
  withoutAnswer,
  assertPlan,
  deliveryDisposition,
  assertPublic,
  assertNotStopped,
  channelPostState,
  heldLane,
  laneRuns,
  laneOf,
  hasPermanentDeliveryFailure,
  leaseDeadline,
  ChannelRunConflict,
  buildChannelResponseInput,
  channelResponseInputsEqual,
} from './channelProtocol';
import { hasChannelAuthority, initializeChannelScope, isChannelScopeClosed } from './channelScope';
import { eraseLateConnections, eraseLateFeedback, lateModels } from './channelLate';
import { responseOwnerFilter, isResponseScopeClosed } from './responseScope';
import { assertChannelOwner, isChannelOwnerClosed } from './channelOwner';
import { createSlackThreadRouteModel } from '~/models/slackRoute';
import { createChannelIndexGate } from './channelIndexes';
import { withoutChannelText } from './channelRunErasure';
import { CONTENTION_ATTEMPTS } from '~/utils/contention';
import { getTenantId } from '~/config/tenantContext';

export type {
  ChannelRunRecord,
  ChannelRunInboundFiles,
  ChannelLaneRecord,
} from '~/models/channelRun';

export type { ChannelLaneScope, ChannelRunEnrollment } from './channelProtocol';
export {
  isHeldLane,
  channelKeyKind,
  channelPostState,
  isChannelKeyKind,
  assertNotStopped,
  ChannelRunConflict,
  buildChannelResponseInput,
  channelResponseInputsEqual,
} from './channelProtocol';

export interface ChannelExecutionContext {
  threadContext?: string;
  /** IANA time zone of the asking person. */
  timezone?: string;
  /** `string` when viewing a channel, `null` when cleared/absent, `undefined` when not inspected. */
  viewedChannelId?: string | null;
}

export interface ChannelInboundFileLimits {
  maxFiles?: number;
  maxTotalBytes?: number;
  contextCharLimit?: number;
}

export type ChannelInboundFileOutcome =
  | { kind: 'ingested'; file: ChannelIngestedFile; limits?: ChannelInboundFileLimits }
  | { kind: 'skipped'; skipped: ChannelSkippedFile };

/** The run that an API key was made for, as a request with that key knows it. */
export interface ChannelKeyRun {
  tenantId: string;
  userId: string;
  apiKeyId: string;
}

/** Who can read the answer of a run in a channel. */
export type ChannelRunAudience = 'everyone' | 'person';
/** Whether a run uses what belongs to its person; `'thread'` when all it keeps is the files of its
 * thread, in a space that only a server that knows such spaces opens. */
export type ChannelRunAccess = boolean | 'thread';

const isDirect = (run: Pick<ChannelRunRecord, 'admission'>): boolean =>
  run.admission.externalChannelId.startsWith('D');

export interface ChannelRunStorage {
  listPendingMetadata(
    cursor: string | undefined,
    limit: number,
  ): Promise<{
    runs: Array<{ tenantId: string; channelId: string; runId: string }>;
    next?: string;
  }>;
  claimAuthorityLost(
    run: ChannelRunRecord,
    owner: string,
    now: number,
    leaseMs: number,
  ): Promise<ChannelRunRecord | null>;
  admit(
    input: ChannelRunEnrollment,
    now: number,
  ): Promise<{ run: ChannelRunRecord; duplicate: boolean }>;
  claim(
    tenantId: string,
    channelId: string,
    owner: string,
    now: number,
    leaseMs: number,
  ): Promise<ChannelRunRecord | null>;
  renew(tenantId: string, fence: ChannelRunFence, now: number, leaseMs: number): Promise<boolean>;
  /**
   * Decides once whether only the asking person may see the run, and marks its thread if so. Asks
   * `usesOwnAccess` only when neither the run nor its thread is decided. Call it while the run
   * holds its thread, before anything is written to the provider.
   */
  decidePrivacy(
    tenantId: string,
    fence: ChannelRunFence,
    now: number,
    usesOwnAccess: (run: ChannelRunRecord, conversationId?: string) => Promise<ChannelRunAccess>,
  ): Promise<ChannelRunRecord>;
  /**
   * Whether the run of this key may use what belongs to its person. A run that others can read may
   * not: it is made private and stopped before this returns, so that asking again gives a private
   * answer. A key without a channel run is allowed.
   */
  allowOwnAccess(key: ChannelKeyRun, now: number): Promise<boolean>;
  /** Who can read the answer of this key's run in a channel. Undefined for a direct message and for
   * a key without a channel run. */
  findAudience(key: ChannelKeyRun): Promise<ChannelRunAudience | undefined>;
  /** Records that the person is told the run works; false when they were told before. */
  tellPrivately(tenantId: string, fence: ChannelRunFence, now: number): Promise<boolean>;
  /** How many messages of its person wait in the thread until this run ends. */
  countWaiting(run: ChannelRunRecord): Promise<number>;
  /** Ends a private run once its answer was sent to the person, or refused in every private way. */
  finishPrivate(
    tenantId: string,
    fence: ChannelRunFence,
    now: number,
    delivered: boolean,
  ): Promise<ChannelRunRecord>;
  /** Sends the answer a person saw to the channel, once: `posting` until it is there, `again` from
   * then on, `failed` when that did not work, `gone` when there is no answer they saw. Leaves out
   * the `omitted` operations of its plan. The caller checks who asks. */
  postPrivate(
    tenantId: string,
    channelId: string,
    runId: string,
    now: number,
    omitted?: string[],
  ): Promise<'posting' | 'again' | 'failed' | 'gone'>;
  /** A held run stopped by another server whose person may not have heard of it yet, and that no
   * gateway is telling them about right now. */
  findInterrupted(
    tenantId: string,
    channelId: string,
    /** The earliest stop to tell of, and the earliest a run that can still be told of came in. */
    since: { stopped: number; received: number },
    now: number,
  ): Promise<ChannelRunRecord | null>;
  /** Gives the notice of such a run to one caller until the lease ends. */
  leaseInterrupted(
    tenantId: string,
    channelId: string,
    runId: string,
    now: number,
    leaseMs: number,
  ): Promise<boolean>;
  /** Records what happened to the notice. `release` lets the next caller have it at once. */
  settleInterrupted(
    tenantId: string,
    channelId: string,
    runId: string,
    now: number,
    outcome: { told?: boolean; cleared?: boolean; release?: boolean },
  ): Promise<void>;
  /** Yield only a drained projection turn, never its execution or actor lane. */
  yieldLease(
    tenantId: string,
    channelId: string,
    fence: ChannelRunFence,
    now: number,
  ): Promise<boolean>;
  read(tenantId: string, channelId: string, runId: string): Promise<ChannelRunRecord | null>;
  readActiveThread(scope: ChannelLaneScope, before: number): Promise<ChannelRunRecord | null>;
  /** Persist one click's immutable target/cutoff; null means no eligible retained target. */
  observeThreadStop(
    scope: ChannelLaneScope,
    eventAt: number,
    observedAt: number,
  ): Promise<{ run: ChannelRunRecord; before: number } | null>;
  prepareExecution(
    tenantId: string,
    fence: ChannelRunFence,
    now: number,
    context?: ChannelExecutionContext,
  ): Promise<ChannelRunRecord>;
  bindResponse(
    tenantId: string,
    fence: ChannelRunFence,
    responseId: string,
    now: number,
  ): Promise<ChannelRunRecord>;
  /** Binds a Response that was stored unnoticed. Absence is not proof that none can follow. */
  recoverResponse(
    tenantId: string,
    fence: ChannelRunFence,
    now: number,
  ): Promise<ChannelRunRecord | null>;
  attachResponseCredential(
    tenantId: string,
    fence: ChannelRunFence,
    credential: { apiKeyId: string; encryptedApiKey: string },
    now: number,
  ): Promise<ChannelRunRecord>;
  /**
   * Ends a cancelled or refused run that never started; Stop wins over a refusal. A run that was
   * given a key counts as never started once that key is deleted and no Response is stored: every
   * Response is authorized by its key again before it executes, so one stored later cannot run.
   */
  finishUnstartedResponse(
    tenantId: string,
    fence: ChannelRunFence,
    now: number,
    refusal?: ChannelRunRefusal | 'content_blocked' | 'waited_too_long',
  ): Promise<ChannelRunRecord>;
  recordInboundFile(
    tenantId: string,
    fence: ChannelRunFence,
    entry: ChannelInboundFileOutcome,
    now: number,
  ): Promise<ChannelRunRecord>;
  finishUnreadableInboundFiles(
    tenantId: string,
    fence: ChannelRunFence,
    failureCode: ChannelRunFailureCode,
    now: number,
  ): Promise<ChannelRunRecord>;
  saveSnapshot(
    tenantId: string,
    fence: ChannelRunFence,
    snapshot: ChannelRunSnapshot,
    now: number,
    generationCreatedAt?: number,
  ): Promise<ChannelRunRecord>;
  savePlan(
    tenantId: string,
    fence: ChannelRunFence,
    plan: ChannelDeliveryPlan,
    now: number,
  ): Promise<ChannelRunRecord>;
  planProgress(
    tenantId: string,
    fence: ChannelRunFence,
    plan: Pick<ChannelRunProgress, 'revision' | 'rendererVersion' | 'text'>,
    now: number,
  ): Promise<ChannelRunRecord>;
  beginProgress(
    tenantId: string,
    fence: ChannelRunFence,
    revision: number,
    now: number,
  ): Promise<ChannelRunRecord>;
  settleProgress(
    tenantId: string,
    fence: ChannelRunFence,
    receipt: Omit<ChannelRunProgress, 'rendererVersion' | 'text'>,
    now: number,
  ): Promise<ChannelRunRecord>;
  /**
   * Records that the streamed message for the answer so far is about to start. Only an executing
   * run without one gets it, or one whose start Slack deferred; otherwise the record is unchanged.
   */
  beginPreview(tenantId: string, fence: ChannelRunFence, now: number): Promise<ChannelRunRecord>;
  settlePreview(
    tenantId: string,
    fence: ChannelRunFence,
    receipt: Omit<ChannelRunPreview, 'rendererVersion'>,
    now: number,
  ): Promise<ChannelRunRecord>;
  reconcileProgress(
    tenantId: string,
    fence: ChannelRunFence,
    receipt: Pick<ChannelRunProgress, 'revision' | 'attempts' | 'externalMessageKey'>,
    now: number,
  ): Promise<ChannelRunRecord>;
  beginDelivery(
    tenantId: string,
    fence: ChannelRunFence,
    operationId: string,
    now: number,
  ): Promise<ChannelRunRecord>;
  settleDelivery(
    tenantId: string,
    fence: ChannelRunFence,
    receipt: ChannelDeliveryReceipt,
    now: number,
  ): Promise<ChannelRunRecord>;
  /** Confirm a previously uncertain send only after verifying its provider receipt. Never resends. */
  reconcileDelivery(
    tenantId: string,
    fence: ChannelRunFence,
    receipt: ChannelDeliveryReceipt & { outcome: 'confirmed' },
    now: number,
  ): Promise<ChannelRunRecord>;
  checkpointUpload(
    tenantId: string,
    fence: ChannelRunFence,
    operationId: string,
    attempts: number,
    upload: NonNullable<ChannelDeliveryReceipt['upload']>,
    now: number,
  ): Promise<ChannelRunRecord>;
  commitDelivery(tenantId: string, fence: ChannelRunFence, now: number): Promise<ChannelRunRecord>;
  markAuthorityLost(
    tenantId: string,
    fence: ChannelRunFence,
    now: number,
  ): Promise<ChannelRunRecord>;
  finishAuthorityLost(tenantId: string, fence: ChannelRunFence, now: number): Promise<void>;
  requestCancel(
    scope: ChannelLaneScope,
    runId: string,
    observed?: { epoch: number; before: number },
  ): Promise<boolean>;
  findDeliveredReply(
    scope: ChannelLaneScope,
    externalMessageKey: string,
  ): Promise<ChannelRunRecord | null>;
  /** Removes lanes and thread routes that a writer stored after their account was erased. Looks
   * once at each new row; true when there may be more. */
  eraseLateRows(limit: number): Promise<boolean>;
}

/** What the steps of a run decide on. The lease has fields of its own. */
const decided = [
  'state',
  'execution',
  'snapshot',
  'progress',
  'preview',
  'plan',
  'receipts',
  'inboundFiles',
  'cancellationRequested',
  'privacy',
  'errorCode',
] as const;

/** The parent of the first message in a conversation. */
const NO_PARENT = '00000000-0000-0000-0000-000000000000';

/** The most times one run may ask Slack to start its streamed message. */
const PREVIEW_ATTEMPTS = 3;

/** A start whose outcome nobody recorded may have reached Slack; it is never repeated. */
function unsettledPreview(run: ChannelRunRecord): Partial<ChannelRunRecord> {
  return run.preview?.outcome === 'inflight'
    ? { preview: { ...run.preview, outcome: 'unknown' } }
    : {};
}

/**
 * Matches a run only while these fields are exactly as they were read. The stored values are
 * compared, not `updatedAt`, which two writes of one millisecond share. `$ifNull` stands for a
 * missing field, and it keeps mongoose from casting the value to one that no row would match.
 */
function unchanged(run: ChannelRunRecord, fields: readonly (typeof decided)[number][] = decided) {
  return {
    $expr: {
      $and: fields.map((field) => ({
        $eq: [{ $ifNull: [`$${field}`, null] }, { $literal: run[field] ?? null }],
      })),
    },
  };
}

const MAX_LANE_DELIVERED_KEYS = 20;

/** Confirmed Slack message keys posted by this run in its channel, excluded from the next turn's intervening context. */
function deliveredLaneMessageKeys(run: ChannelRunRecord): string[] {
  const prefix = `${run.admission.externalChannelId}:`;
  const keys = new Set<string>();
  if (run.preview?.outcome === 'confirmed' && run.preview.externalMessageKey?.startsWith(prefix)) {
    keys.add(run.preview.externalMessageKey);
  }
  for (const receipt of run.receipts) {
    if (receipt.outcome === 'confirmed' && receipt.externalMessageKey?.startsWith(prefix)) {
      keys.add(receipt.externalMessageKey);
      if (keys.size >= MAX_LANE_DELIVERED_KEYS) break;
    }
  }
  return [...keys];
}

function authorityLost(run: ChannelRunRecord, now: number): Partial<ChannelRunRecord> {
  return {
    cancellationRequested: true,
    errorCode: 'channel_authority_changed',
    // A run that another server stopped already keeps what that server recorded of it.
    ...(run.errorCode === 'channel_authority_changed' ? {} : { revokedAt: now }),
    receipts: run.receipts.map((receipt) =>
      receipt.outcome === 'inflight' ? { ...receipt, outcome: 'unknown' as const } : receipt,
    ),
    ...(run.progress?.outcome === 'inflight'
      ? { progress: { ...run.progress, outcome: 'unknown' as const } }
      : {}),
    ...unsettledPreview(run),
  };
}

/**
 * One answer per message: the run ID that a Slack message has, whichever of Slack's events brings
 * it. The unique run index gives an ID once. Retries and shortcuts are other requests, with IDs of
 * their own.
 */
function messageRunId({ channelId, admission }: ChannelRunEnrollment): string | undefined {
  const { eventId, actor, externalMessageKey } = admission;
  if (!eventId.startsWith('Ev')) return undefined;
  const { teamId, appId } = actor;
  return digest({ channelId, teamId, appId, externalMessageKey }).replace(
    /^(.{8})(.{4})(.{4})(.{4})(.{12}).*$/,
    '$1-$2-$3-$4-$5',
  );
}

/** How far the clock of this server may be behind Slack's. */
const CLOCK_SKEW_MS = 300_000;

/** A message's run from before runs took the message's ID: it came in after the message was written. */
function earlierMessageRun({ actor, externalMessageKey }: ChannelRunEnrollment['admission']) {
  const colon = externalMessageKey.indexOf(':');
  if (colon < 0) return null;
  const ts = externalMessageKey.slice(colon + 1);
  if (!/^\d+(?:\.\d+)?$/.test(ts)) return null;
  const written = Number(ts) * 1000;
  if (!Number.isFinite(written)) return null;
  return {
    'admission.actor.teamId': actor.teamId,
    'admission.actor.appId': actor.appId,
    'admission.externalMessageKey': externalMessageKey,
    'admission.eventId': { $regex: '^Ev' },
    receivedAt: { $gte: written - CLOCK_SKEW_MS },
  };
}

/**
 * Every step is one conditional write, in an order that the next claim or a repeated call can pick
 * up after any of them. A lane names the one run that may work in its thread. It is set before the
 * run gets a lease and released before the run ends, so a stopped server never blocks a thread.
 */
export function createChannelRunStorage(
  mongoose: typeof import('mongoose'),
  options: Partial<ChannelStorageConfig> = {},
): ChannelRunStorage {
  const limits = channelStorageConfigSchema.parse(options);
  const runs = () => mongoose.model<ChannelRunRecord>('ChannelRun');
  const lanes = () => mongoose.model<ChannelLaneRecord>('ChannelLane');
  const threads = createSlackThreadRouteModel(mongoose);
  const ensureIndexes = createChannelIndexGate(() => [runs(), lanes(), threads]);
  const ensureLateIndexes = createChannelIndexGate(() => lateModels(mongoose));
  const terminalUnset = { leaseOwner: 1, 'execution.encryptedApiKey': 1 } as const;
  const predicate = (tenantId: string, fence: ChannelRunFence, now: number) => ({
    tenantId,
    runId: fence.runId,
    leaseOwner: fence.owner,
    leaseEpoch: fence.epoch,
    leaseExpiresAt: { $gt: now },
    state: { $in: activeStates },
  });
  const ownerOf = (tenantId: string, userId: string) => ({
    userId,
    tenantId: tenantId === '_' ? undefined : tenantId,
  });
  const isDuplicate = (error: unknown) =>
    error instanceof mongoose.mongo.MongoServerError && error.code === 11000;
  async function owned(tenantId: string, fence: ChannelRunFence, now: number) {
    const run = await runs()
      .findOne(predicate(tenantId, fence, now))
      .read('primary')
      .lean();
    if (!run) throw new ChannelRunConflict('stale_fence');
    return run;
  }
  /** Decides on the run as it is and stores the result only if nothing changed in between. */
  async function revise(
    tenantId: string,
    fence: ChannelRunFence,
    now: number,
    change: (run: ChannelRunRecord) => Promise<Partial<ChannelRunRecord> | null>,
  ): Promise<ChannelRunRecord | null> {
    await ensureIndexes();
    for (let attempt = 0; attempt < CONTENTION_ATTEMPTS; attempt++) {
      const run = await owned(tenantId, fence, now);
      const patch = await change(run);
      if (!patch) return null;
      if (!Object.keys(patch).length) return run;
      const result = await runs()
        .findOneAndUpdate(
          { ...predicate(tenantId, fence, now), ...unchanged(run) },
          { $set: patch },
          { returnDocument: 'after' },
        )
        .lean();
      if (result) return result;
    }
    throw new Error('Channel run is contended');
  }
  async function mutate(
    tenantId: string,
    fence: ChannelRunFence,
    now: number,
    change: (run: ChannelRunRecord) => Promise<Partial<ChannelRunRecord>>,
  ): Promise<ChannelRunRecord> {
    const run = await revise(tenantId, fence, now, change);
    if (!run) throw new ChannelRunConflict('invalid_transition');
    return run;
  }
  async function isActive(tenantId: string, runId: string): Promise<boolean> {
    const run = await runs()
      .exists({ tenantId, runId, state: { $in: activeStates } })
      .read('primary');
    return run != null;
  }
  const releaseLane = (tenantId: string, laneId: string, runId: string) =>
    lanes().updateOne(
      { tenantId, laneId: laneOf(laneId), activeRunId: runId },
      { $unset: { activeRunId: 1 } },
    );
  /** Marks the thread a run works in, before the run itself: a server that stops in between leaves
   * a private thread, and the next claim makes the run private. Null when the run lost its thread. */
  async function markPrivate({ tenantId, laneId, runId }: ChannelRunRecord) {
    const held = { tenantId, laneId: laneOf(laneId), activeRunId: runId };
    await lanes().updateOne({ ...held, private: null }, { $set: { private: { runId } } });
    const lane = await lanes().findOne(held).read('primary').lean();
    if (!lane?.private) return null;
    return {
      laneId: heldLane(laneId),
      privacy: { private: true, ...(lane.private.runId === runId ? { first: true } : {}) },
    };
  }
  const findKeyRun = ({ tenantId, userId, apiKeyId }: ChannelKeyRun) =>
    runs()
      .findOne({ tenantId, 'principal.userId': userId, 'execution.apiKeyId': apiKeyId })
      .read('primary')
      .lean();
  /** What a writer that was already on its way could still store for an erased account. */
  async function eraseOwnerRows(tenantId: string, userId: string): Promise<void> {
    await lanes().deleteMany({ tenantId, userId });
    await threads.deleteMany({
      tenantId: tenantId === '_' ? { $in: [null, ''] } : tenantId,
      userId,
    });
  }
  /** Two requests can both try to insert a row that does not exist yet; the second one finds it. */
  async function repeated<T>(write: () => Promise<T>): Promise<T> {
    try {
      return await write();
    } catch (error) {
      if (!isDuplicate(error)) throw error;
      return write();
    }
  }
  const threadKey = ({ tenantId, workspaceId, admission }: ChannelRunEnrollment) => ({
    tenantId: tenantId === '_' ? null : tenantId,
    workspaceId,
    externalUserId: admission.actor.externalUserId,
    externalThreadKey: admission.externalThreadKey,
  });
  /**
   * A thread stays with the channel that was first used in it. True while no message in it has been
   * accepted; `confirmThread` then has to follow the acceptance.
   */
  async function bindThread(input: ChannelRunEnrollment): Promise<boolean> {
    if (!input.workspaceId) return false;
    const key = threadKey(input);
    const { channelId } = input;
    const { userId } = input.principal;
    const thread = await threads.findOne(key).read('primary').lean();
    if (thread && thread.channelId !== channelId)
      throw new ChannelRunConflict('thread_route_changed');
    if (thread?.userId === userId) return thread.pending === true;
    try {
      const bound = await repeated(() =>
        threads
          .findOneAndUpdate(
            { ...key, channelId },
            { $set: { userId, unchecked: true }, $setOnInsert: { pending: true } },
            { upsert: true, returnDocument: 'after' },
          )
          .lean(),
      );
      return bound?.pending === true;
    } catch (error) {
      if (isDuplicate(error)) throw new ChannelRunConflict('thread_route_changed');
      throw error;
    }
  }
  /** From here on the thread stays. If it was freed meanwhile it is bound again, which makes a
   * new row that has to be compared with the deletions once more. */
  async function confirmThread(
    input: ChannelRunEnrollment,
    assertAuthority: () => Promise<void>,
  ): Promise<void> {
    const { channelId } = input;
    for (let attempt = 0; attempt < CONTENTION_ATTEMPTS; attempt++) {
      const kept = await threads.updateOne(
        { ...threadKey(input), channelId },
        { $unset: { pending: 1 } },
      );
      if (kept.matchedCount) return;
      const unconfirmed = await bindThread(input);
      await assertAuthority();
      if (!unconfirmed) return;
    }
    throw new Error('Channel thread is contended');
  }
  /**
   * Frees a thread that no accepted message uses. A message that is just being accepted confirms
   * the thread after its run is stored, and binds it again if it is gone.
   */
  async function freeThread(
    thread: Omit<SlackThreadRouteRecord, 'userId' | 'tenantId'> & { tenantId?: string | null },
  ): Promise<void> {
    const { tenantId, workspaceId, externalUserId, externalThreadKey, channelId } = thread;
    // An older server stores its run without confirming the thread.
    const used = await runs()
      .exists({
        tenantId: tenantId || '_',
        workspaceId,
        'admission.actor.externalUserId': externalUserId,
        'admission.externalThreadKey': externalThreadKey,
      })
      .read('primary');
    if (used) return;
    await threads.deleteOne({
      tenantId: tenantId || { $in: [null, ''] },
      workspaceId,
      externalUserId,
      externalThreadKey,
      channelId,
      pending: true,
    });
  }
  /** Whether a stopped run left an answer that the next run can continue from: text that the thread
   * shows, and a reply in the conversation. The reply can be missing, for example after a deletion. */
  async function leftReply({ execution, snapshot, principal, tenantId }: ChannelRunRecord) {
    if (!execution?.responseId || !snapshot?.text) return false;
    const { responseId: messageId, conversationId } = execution;
    return hasReply(ownerOf(tenantId, principal.userId), {
      messageId,
      conversationId,
      finish_reason: 'cancelled',
    });
  }
  async function hasReply(
    owner: ResponseOwner,
    reply: Pick<IMessage, 'messageId' | 'conversationId' | 'finish_reason'>,
  ): Promise<boolean> {
    const { tenantId, userId: user } = responseOwnerFilter(owner);
    const found = await mongoose
      .model<IMessage>('Message')
      .exists({ ...reply, user, tenantId })
      .read('primary');
    return found != null;
  }
  /**
   * Where a run goes on: after the last answer of its thread, or in a new conversation once that
   * answer is gone. Its owner can delete it at any time, and a run that asks to continue from a
   * missing answer is refused on every attempt.
   */
  async function continueFrom(
    { tenantId, principal }: ChannelRunRecord,
    last: { conversationId?: string; messageId?: string },
  ): Promise<
    Pick<NonNullable<ChannelRunRecord['execution']>, 'conversationId' | 'parentMessageId'>
  > {
    const { conversationId, messageId } = last;
    if (conversationId && messageId && messageId !== NO_PARENT) {
      const owner = ownerOf(tenantId, principal.userId);
      const [closed, kept] = await Promise.all([
        isResponseScopeClosed(mongoose, owner, conversationId),
        hasReply(owner, { conversationId, messageId }),
      ]);
      if (kept && !closed) return { conversationId, parentMessageId: messageId };
    }
    return { conversationId: randomUUID(), parentMessageId: NO_PARENT };
  }
  /** Whether a response of the run was stored, also one that the run doesn't know of yet. */
  async function hasResponse({ tenantId, principal, runId }: ChannelRunRecord): Promise<boolean> {
    const response = await mongoose
      .model<StoredResponseRecord>('StoredResponse')
      .exists({
        ...responseOwnerFilter(ownerOf(tenantId, principal.userId)),
        requestKey: `channel:${runId}`,
      })
      .read('primary');
    return response != null;
  }
  /**
   * Takes the text out of a run that ended after its conversation was deleted. Asked once the end
   * is stored: a deletion that closes the conversation later finds the ended run by itself.
   */
  async function forgetIfDeleted(run: ChannelRunRecord): Promise<ChannelRunRecord> {
    const { tenantId, runId, execution, principal } = run;
    const owner = ownerOf(tenantId, principal.userId);
    if (!execution || !(await isResponseScopeClosed(mongoose, owner, execution.conversationId)))
      return run;
    const kept = await runs()
      .findOneAndUpdate({ tenantId, runId }, withoutChannelText, { returnDocument: 'after' })
      .lean();
    return kept ?? run;
  }
  const keyExists = async (keyId: string): Promise<boolean> =>
    (await mongoose.model('AgentApiKey').exists({ _id: keyId }).read('primary')) != null;
  async function responseBinding(
    run: ChannelRunRecord,
    responseId?: string,
  ): Promise<Partial<ChannelRunRecord> | null> {
    if (
      !run.execution ||
      (run.state !== 'executing' && run.execution.protocol !== 'responses') ||
      run.execution.deliveryKey != null ||
      run.execution.enqueueAttemptedAt != null ||
      (run.execution.responseId != null && run.execution.responseId !== responseId)
    )
      throw new ChannelRunConflict('invalid_transition');
    const response = await mongoose
      .model<StoredResponseRecord>('StoredResponse')
      .findOne({
        ...responseOwnerFilter(ownerOf(run.tenantId, run.principal.userId)),
        agentId: run.agentId,
        ...(responseId === undefined ? {} : { responseId }),
        requestKey: `channel:${run.runId}`,
        ...(run.execution.apiKeyId ? { sourceKeyId: run.execution.apiKeyId } : {}),
      })
      .read('primary')
      .lean();
    if (!response) return null;
    const request: {
      input?: unknown;
      model?: string;
      previous_response_id?: string;
      background?: boolean;
      store?: boolean;
    } = JSON.parse(response.requestJSON);
    const previous =
      run.execution.parentMessageId === NO_PARENT ? undefined : run.execution.parentMessageId;
    const expectedInput = buildChannelResponseInput(run);
    const isSealedFileInput =
      Array.isArray(expectedInput) &&
      request.input != null &&
      typeof request.input === 'object' &&
      !Array.isArray(request.input) &&
      Object.keys(request.input).length === 1 &&
      typeof (request.input as { sealedFileInput?: unknown }).sealedFileInput === 'string' &&
      (request.input as { sealedFileInput: string }).sealedFileInput.length > 0;
    /* Only the input of a stored request is sealed and the fingerprint covers the request as
     * sent, so every other field is taken from the record rather than listed again here. */
    const inputMatches = isSealedFileInput
      ? digest({ ...request, input: expectedInput }) === response.fingerprint
      : channelResponseInputsEqual(request.input, expectedInput);
    if (
      request.model !== run.agentId ||
      !inputMatches ||
      (run.execution.responseId == null && request.previous_response_id !== previous) ||
      request.background !== true ||
      request.store === false
    )
      throw new ChannelRunConflict('invalid_transition');
    return {
      execution: {
        ...run.execution,
        protocol: 'responses',
        responseId: response.responseId,
        conversationId: response.conversationId,
        parentMessageId: response.parentMessageId,
        ...(response.generationCreatedAt == null
          ? {}
          : { generationCreatedAt: response.generationCreatedAt }),
      },
    };
  }
  return {
    async listPendingMetadata(cursor, limit) {
      if (
        !Number.isSafeInteger(limit) ||
        limit < 1 ||
        limit > limits.maxMetadataPageSize ||
        (cursor && !mongoose.isValidObjectId(cursor))
      )
        throw new Error('Invalid run metadata page');
      await ensureIndexes();
      const records = await runs()
        .find({ state: { $in: activeStates }, ...(cursor ? { _id: { $gt: cursor } } : {}) })
        .select({ _id: 1, tenantId: 1, channelId: 1, runId: 1 })
        .sort({ _id: 1 })
        .limit(limit + 1)
        .lean();
      const page = records.slice(0, limit);
      return {
        runs: page.map(({ tenantId, channelId, runId }) => ({ tenantId, channelId, runId })),
        ...(records.length > limit ? { next: String(page[page.length - 1]._id) } : {}),
      };
    },
    async claimAuthorityLost(run, owner, now, leaseMs) {
      if (!owner || !Number.isSafeInteger(leaseMs) || leaseMs <= 0)
        throw new Error('Invalid cleanup lease');
      await ensureIndexes();
      const filter = {
        tenantId: run.tenantId,
        channelId: run.channelId,
        runId: run.runId,
        leaseEpoch: run.leaseEpoch,
        state: { $in: activeStates },
        $or: [
          { errorCode: { $ne: 'channel_authority_changed' } },
          { leaseExpiresAt: { $lte: now } },
        ],
      };
      for (let attempt = 0; attempt < CONTENTION_ATTEMPTS; attempt++) {
        const current = await runs().findOne(filter).read('primary').lean();
        if (!current) return null;
        const claimed = await runs()
          .findOneAndUpdate(
            { ...filter, ...unchanged(current, ['receipts', 'progress', 'preview']) },
            {
              $set: {
                ...authorityLost(current, now),
                leaseOwner: owner,
                leaseExpiresAt: leaseDeadline(now, leaseMs),
              },
              $inc: { leaseEpoch: 1 },
            },
            { returnDocument: 'after' },
          )
          .lean();
        if (claimed) return claimed;
      }
      throw new Error('Channel run is contended');
    },
    async admit(input, now) {
      const { tenantId, channelId } = input;
      const { actor } = input.admission;
      const owner = ownerOf(tenantId, input.principal.userId);
      assertChannelOwner(owner);
      await ensureIndexes();
      // Nothing here needs the row, but feedback and route changes still lock it.
      await initializeChannelScope(mongoose, tenantId, channelId);
      const assertAuthority = async () => {
        const [erased, allowed] = await Promise.all([
          isChannelOwnerClosed(mongoose, owner),
          hasChannelAuthority(mongoose, {
            tenantId,
            channelId,
            agentId: input.agentId,
            channelRevision: input.principal.channelRevision,
            teamId: actor.teamId,
            appId: actor.appId,
            principal: input.principal,
            externalUserId: actor.externalUserId,
            now,
          }),
        ]);
        if (erased) await eraseOwnerRows(tenantId, owner.userId);
        if (erased || !allowed) throw new ChannelRunConflict('invalid_transition');
      };
      const payloadHash = digest(input.admission);
      const messageId = messageRunId(input);
      const replay = async () => {
        const delivery = {
          'admission.actor.teamId': actor.teamId,
          'admission.actor.appId': actor.appId,
          'admission.eventId': input.admission.eventId,
        };
        const earlier = messageId ? earlierMessageRun(input.admission) : null;
        const existing = await runs()
          .findOne({
            tenantId,
            channelId,
            ...(messageId
              ? { $or: [delivery, { runId: messageId }, ...(earlier ? [earlier] : [])] }
              : delivery),
          })
          .read('primary')
          .lean();
        if (!existing) return null;
        /** Another event of a message that has its run already. */
        if (existing.admission.eventId !== input.admission.eventId)
          return { run: existing, duplicate: true };
        if (
          existing.payloadHash !== payloadHash ||
          existing.agentId !== input.agentId ||
          digest(existing.principal) !== digest(input.principal)
        )
          throw new ChannelRunConflict('event_conflict');
        return { run: existing, duplicate: true };
      };
      await assertAuthority();
      const prior = await replay();
      if (prior) return prior;
      const unconfirmed = await bindThread(input);
      const laneId = laneKey(input);
      // The number is taken before the run is stored. A message that comes in after this one was
      // confirmed therefore gets a higher number, and a stopped server only leaves a gap.
      const lane = await repeated(() =>
        lanes()
          .findOneAndUpdate(
            { tenantId, laneId },
            {
              $inc: { nextSequence: 1 },
              $setOnInsert: { channelId, userId: owner.userId, unchecked: true },
            },
            { upsert: true, returnDocument: 'after' },
          )
          .lean(),
      );
      if (!lane) throw new Error('Channel lane unavailable');
      const runId = messageId ?? randomUUID();
      try {
        const record = await runs().create({
          ...input,
          runId,
          laneId,
          payloadHash,
          sequence: lane.nextSequence,
          receivedAt: now,
          state: 'queued',
          leaseEpoch: 0,
          leaseExpiresAt: 0,
          receipts: [],
          cancellationRequested: false,
        });
        await assertAuthority();
        if (unconfirmed) await confirmThread(input, assertAuthority);
        return { run: record.toObject(), duplicate: false };
      } catch (error) {
        const refused = error instanceof ChannelRunConflict;
        if (!refused && !isDuplicate(error)) throw error;
        // A worker that was faster asks for authority itself before it does anything.
        if (refused) await runs().deleteOne({ tenantId, runId, state: 'queued', leaseEpoch: 0 });
        if (lane.nextSequence === 1)
          await lanes().deleteOne({
            tenantId,
            laneId,
            nextSequence: 1,
            activeRunId: null,
            stopObservation: null,
          });
        if (refused) {
          const { workspaceId } = input;
          if (unconfirmed && workspaceId)
            await freeThread({ ...threadKey(input), workspaceId, channelId });
          throw error;
        }
        const winner = await replay();
        if (!winner) throw error;
        await assertAuthority();
        return winner;
      }
    },
    async claim(tenantId, channelId, owner, now, leaseMs) {
      if (!owner || !Number.isSafeInteger(leaseMs) || leaseMs <= 0)
        throw new Error('Invalid channel lease');
      await ensureIndexes();
      const candidates = await runs()
        .find({
          tenantId,
          channelId,
          state: { $in: activeStates },
          leaseExpiresAt: { $lte: now },
        })
        .sort({ claimCheckedAt: 1, receivedAt: 1, sequence: 1 })
        .hint('channel_run_fair_claim')
        .limit(limits.claimBatchSize)
        .read('primary')
        .lean();
      const holders = new Map<string, string | null>();
      const laneCursors = new Map<
        string,
        { lastExternalMessageKey?: string; lastDeliveredMessageKeys?: string[] }
      >();
      /** The run that the lane names, '' for a free lane and null for a lane that is gone. */
      const holder = async (laneId: string): Promise<string | null> => {
        const known = holders.get(laneId);
        if (known !== undefined) return known;
        const lane = await lanes().findOne({ tenantId, laneId }).read('primary').lean();
        let runId = lane && (lane.activeRunId ?? '');
        // A server took the lane for a run that had just ended, and stopped before it noticed.
        if (runId && !(await isActive(tenantId, runId))) {
          await releaseLane(tenantId, laneId, runId);
          runId = '';
        }
        holders.set(laneId, runId);
        laneCursors.set(laneId, {
          lastExternalMessageKey: lane?.lastExternalMessageKey,
          lastDeliveredMessageKeys: lane?.lastDeliveredMessageKeys,
        });
        return runId;
      };
      /** A started run finishes first, also when a message with a lower number arrives late.
       * Otherwise the two would wait for each other. */
      const hasPredecessor = async ({ runId, laneId, sequence, execution }: ChannelRunRecord) =>
        !execution &&
        (await runs()
          .exists({
            tenantId,
            laneId: laneRuns(laneId),
            runId: { $ne: runId },
            state: { $in: activeStates },
            $or: [{ sequence: { $lt: sequence } }, { execution: { $exists: true } }],
          })
          .hint('channel_run_active_predecessor')
          .read('primary')) != null;
      for (const run of candidates) {
        const { runId, leaseEpoch, leaseExpiresAt } = run;
        const laneId = laneOf(run.laneId);
        const current = await holder(laneId);
        const held = current === runId;
        if (!held && (current !== '' || (await hasPredecessor(run)))) {
          await runs().updateOne(
            { tenantId, runId, leaseEpoch, leaseExpiresAt },
            { $set: { claimCheckedAt: now } },
          );
          continue;
        }
        // This one write decides which run works in the thread.
        if (!held) {
          const taken = await lanes().updateOne(
            { tenantId, laneId, activeRunId: null },
            { $set: { activeRunId: runId } },
          );
          if (taken.matchedCount !== 1) continue;
        }
        // An expired sender may have reached Slack. Recovery must never turn this into a repost.
        const receipts = run.receipts.map((receipt) =>
          receipt.outcome === 'inflight' ? { ...receipt, outcome: 'unknown' as const } : receipt,
        );
        const claimed = await runs()
          .findOneAndUpdate(
            {
              tenantId,
              runId,
              leaseEpoch,
              leaseExpiresAt,
              state: { $in: activeStates },
              ...unchanged(run, ['receipts', 'progress', 'preview']),
            },
            {
              $set: {
                leaseOwner: owner,
                leaseExpiresAt: leaseDeadline(now, leaseMs),
                claimCheckedAt: now,
                receipts,
                ...(run.progress?.outcome === 'inflight'
                  ? { progress: { ...run.progress, outcome: 'unknown' } }
                  : {}),
                ...unsettledPreview(run),
              },
              $inc: { leaseEpoch: 1 },
            },
            { returnDocument: 'after' },
          )
          .lean();
        if (claimed) {
          const laneCursor = claimed.state === 'queued' ? laneCursors.get(laneId) : undefined;
          const previousExternalMessageKey = laneCursor?.lastExternalMessageKey;
          const previousDeliveredMessageKeys = laneCursor?.lastDeliveredMessageKeys?.length
            ? laneCursor.lastDeliveredMessageKeys
            : undefined;
          return previousExternalMessageKey || previousDeliveredMessageKeys
            ? {
                ...claimed,
                ...(previousExternalMessageKey ? { previousExternalMessageKey } : {}),
                ...(previousDeliveredMessageKeys ? { previousDeliveredMessageKeys } : {}),
              }
            : claimed;
        }
        // Another worker has the run, or it ended after the list was read.
        holders.delete(laneId);
        laneCursors.delete(laneId);
        if (!(await isActive(tenantId, runId))) await releaseLane(tenantId, laneId, runId);
      }
      return null;
    },
    async decidePrivacy(tenantId, fence, now, usesOwnAccess) {
      let own: ChannelRunAccess | undefined;
      return mutate(tenantId, fence, now, async (run) => {
        if (run.privacy?.private) return {};
        const lane = await lanes()
          .findOne({ tenantId, laneId: laneOf(run.laneId), activeRunId: run.runId })
          .read('primary')
          .lean();
        if (!lane) throw new ChannelRunConflict('stale_fence');
        if (!lane.private) {
          if (run.privacy?.private === false) return {};
          own ??= await usesOwnAccess(run, lane.conversationId);
          if (own !== true)
            return {
              privacy: { private: false },
              ...(own === 'thread' ? { laneId: heldLane(run.laneId) } : {}),
            };
        }
        const mark = await markPrivate(run);
        if (!mark) throw new ChannelRunConflict('stale_fence');
        return mark;
      });
    },
    async findAudience(key) {
      const run = await findKeyRun(key);
      if (!run || isDirect(run)) return undefined;
      return run.privacy?.private ? 'person' : 'everyone';
    },
    async allowOwnAccess(key, now) {
      const { tenantId } = key;
      for (let attempt = 0; attempt < CONTENTION_ATTEMPTS; attempt++) {
        const run = await findKeyRun(key);
        if (!run || isDirect(run)) return true;
        if (run.privacy?.private) return !run.privacy.stopped;
        // What is planned was written before; the person's access is refused all the same.
        if (run.plan || !activeStates.includes(run.state)) return false;
        const mark = await markPrivate(run);
        if (!mark) return false;
        const stopped = await runs().updateOne(
          {
            tenantId,
            runId: run.runId,
            state: { $in: activeStates },
            ...unchanged(run, ['privacy', 'snapshot', 'plan']),
          },
          {
            $set: {
              ...mark,
              privacy: { ...mark.privacy, stopped: true, toldAt: now },
              cancellationRequested: true,
              ...(run.snapshot ? { snapshot: withoutAnswer(run.snapshot) } : {}),
            },
          },
        );
        if (stopped.modifiedCount === 1) return false;
      }
      throw new Error('Channel run is contended');
    },
    async countWaiting({ tenantId, laneId }) {
      return runs().countDocuments({
        tenantId,
        laneId: laneRuns(laneOf(laneId)),
        state: 'queued',
      });
    },
    async tellPrivately(tenantId, fence, now) {
      const told = await revise(tenantId, fence, now, async ({ privacy }) =>
        privacy?.private && !privacy.toldAt ? { privacy: { ...privacy, toldAt: now } } : null,
      );
      return told != null;
    },
    async finishPrivate(tenantId, fence, now, delivered) {
      await ensureIndexes();
      for (let attempt = 0; attempt < CONTENTION_ATTEMPTS; attempt++) {
        const ended = await runs()
          .findOne({ tenantId, runId: fence.runId, 'privacy.shownAt': { $exists: true } })
          .read('primary')
          .lean();
        if (ended) return ended;
        const run = await owned(tenantId, fence, now);
        const { runId, execution, privacy, snapshot } = run;
        const complete = run.plan != null || privacy?.stopped;
        if (!privacy?.private || !complete || !snapshot || run.state !== 'delivering')
          throw new ChannelRunConflict('invalid_transition');
        let state: ChannelRunRecord['state'] = 'failed';
        if (snapshot.status === 'completed') state = 'delivered';
        else if (snapshot.status === 'cancelled') state = 'cancelled';
        const moves =
          !privacy.stopped &&
          (state === 'delivered' || (state === 'cancelled' && (await leftReply(run))));
        const released = await lanes().updateOne(
          { tenantId, laneId: laneOf(run.laneId), activeRunId: runId },
          {
            $unset: { activeRunId: 1 },
            ...(moves
              ? {
                  $set: {
                    'private.conversationId': execution?.conversationId,
                    'private.responseId': execution?.responseId,
                    lastExternalMessageKey: run.admission.externalMessageKey,
                    lastDeliveredMessageKeys: [],
                  },
                }
              : {}),
          },
        );
        if (
          released.matchedCount !== 1 &&
          !(await lanes()
            .exists({ tenantId, laneId: laneOf(run.laneId) })
            .read('primary'))
        )
          throw new ChannelRunConflict('stale_fence');
        const result = await runs()
          .findOneAndUpdate(
            { ...predicate(tenantId, fence, now), ...unchanged(run) },
            {
              $set: {
                state,
                deliveredAt: now,
                leaseExpiresAt: 0,
                privacy: { ...privacy, shownAt: now, ...(delivered ? {} : { undelivered: true }) },
              },
              $unset: terminalUnset,
            },
            { returnDocument: 'after' },
          )
          .lean();
        if (result) return forgetIfDeleted(result);
      }
      throw new Error('Channel run is contended');
    },
    async postPrivate(tenantId, channelId, runId, now, omitted = []) {
      const shown = { tenantId, channelId, runId, 'privacy.shownAt': { $exists: true } };
      const posted = await runs().updateOne(
        {
          ...shown,
          state: 'delivered',
          plan: { $exists: true },
          'snapshot.status': 'completed',
          'privacy.stopped': { $ne: true },
          'privacy.undelivered': { $ne: true },
          'privacy.postedAt': { $exists: false },
        },
        {
          $set: {
            state: 'delivering',
            'privacy.postedAt': now,
            leaseExpiresAt: 0,
            claimCheckedAt: 0,
          },
          // The answer is written, so its key is not needed again and may have expired.
          $unset: { 'execution.apiKeyId': 1 },
          ...(omitted.length
            ? {
                $pull: {
                  'plan.parts': { operationId: { $in: omitted } },
                  receipts: { operationId: { $in: omitted } },
                },
              }
            : {}),
        },
      );
      if (posted.modifiedCount === 1) return 'posting';
      const run = await runs().findOne(shown).read('primary').lean();
      const state = run ? channelPostState(run) : 'gone';
      if (state === 'ready') throw new Error('Channel run is contended');
      return state;
    },
    async renew(tenantId, fence, now, leaseMs) {
      const result = await runs().updateOne(predicate(tenantId, fence, now), {
        $max: { leaseExpiresAt: leaseDeadline(now, leaseMs) },
      });
      return result.matchedCount === 1;
    },
    async findInterrupted(tenantId, channelId, since, now) {
      await ensureIndexes();
      return (
        runs()
          .findOne({
            tenantId,
            channelId,
            state: 'cancelled',
            leaseExpiresAt: 0,
            receivedAt: { $gte: since.received },
            updatedAt: { $gte: new Date(since.stopped) },
            errorCode: 'channel_authority_changed',
            revokedAt: null,
            laneId: /^held:/,
            'execution.apiKeyId': { $exists: true },
            'notice.doneAt': null,
            $or: [{ 'notice.leaseUntil': null }, { 'notice.leaseUntil': { $lte: now } }],
          })
          /** Not the index of a thread's lane, which would read every old run of the channel. */
          .hint({ tenantId: 1, channelId: 1, state: 1, leaseExpiresAt: 1, receivedAt: 1 })
          .read('primary')
          .lean()
      );
    },
    async leaseInterrupted(tenantId, channelId, runId, now, leaseMs) {
      const result = await runs().updateOne(
        {
          tenantId,
          channelId,
          runId,
          errorCode: 'channel_authority_changed',
          'notice.doneAt': null,
          $or: [{ 'notice.leaseUntil': null }, { 'notice.leaseUntil': { $lte: now } }],
        },
        { $set: { 'notice.leaseUntil': leaseDeadline(now, leaseMs) } },
        // `updatedAt` stays the time of the stop, which the window for the notice counts from.
        { timestamps: false },
      );
      return result.modifiedCount === 1;
    },
    async settleInterrupted(tenantId, channelId, runId, now, { told, cleared, release }) {
      const set = {
        ...(told ? { 'notice.toldAt': now } : {}),
        ...(cleared ? { 'notice.doneAt': now } : {}),
      };
      const unset = release ? { $unset: { 'notice.leaseUntil': 1 as const } } : {};
      if (!told && !cleared && !release) return;
      await runs().updateOne(
        { tenantId, channelId, runId, errorCode: 'channel_authority_changed' },
        { ...(told || cleared ? { $set: set } : {}), ...unset },
        { timestamps: false },
      );
    },
    async yieldLease(tenantId, channelId, fence, now) {
      if ((getTenantId() ?? '_') !== tenantId) return false;
      const result = await runs().updateOne(
        {
          ...predicate(tenantId, fence, now),
          channelId,
          plan: { $exists: false },
          $or: [
            // It writes nothing more in the channel, so nothing it wrote has to be settled first.
            { state: { $in: activeStates }, 'privacy.stopped': true },
            {
              state: { $in: ['executing', 'requires_action', 'blocked'] },
              'execution.protocol': 'responses',
              'execution.responseId': { $type: 'string' },
              'progress.outcome': { $nin: ['inflight', 'unknown'] },
              receipts: { $not: { $elemMatch: { outcome: { $in: ['inflight', 'unknown'] } } } },
            },
          ],
        },
        {
          // Clearing owner invalidates its fence immediately; expiry records the
          // configured next eligibility, not continued execution ownership.
          $set: { leaseExpiresAt: now + limits.projectionYieldMs },
          $unset: { leaseOwner: 1 },
        },
      );
      return result.modifiedCount === 1;
    },
    async read(tenantId, channelId, runId) {
      return runs().findOne({ tenantId, channelId, runId }).lean();
    },
    async prepareExecution(tenantId, fence, now, context) {
      return mutate(tenantId, fence, now, async (run) => {
        const { execution } = run;
        if (execution) {
          const { responseId, conversationId, parentMessageId: messageId } = execution;
          if (responseId || run.cancellationRequested || messageId === NO_PARENT) return {};
          const next = await continueFrom(run, { conversationId, messageId });
          if (next.parentMessageId === messageId || (await hasResponse(run))) return {};
          return { execution: { ...execution, ...next } };
        }
        if (run.state !== 'queued') throw new ChannelRunConflict('invalid_transition');
        const lane = await lanes()
          .findOne({ tenantId, laneId: laneOf(run.laneId), activeRunId: run.runId })
          .read('primary')
          .lean();
        if (!lane) throw new ChannelRunConflict('stale_fence');
        const last = run.privacy?.private && lane.private?.responseId ? lane.private : lane;
        let viewedChannelId: string | null | undefined;
        if (context?.viewedChannelId === null) {
          if (lane.lastViewedChannelId) {
            viewedChannelId = null;
          }
        } else if (
          context?.viewedChannelId &&
          context.viewedChannelId !== run.admission.externalChannelId &&
          context.viewedChannelId !== lane.lastViewedChannelId
        ) {
          viewedChannelId = context.viewedChannelId;
        }
        return {
          state: 'executing',
          execution: {
            requestId: run.runId,
            ...(await continueFrom(run, {
              conversationId: last.conversationId,
              messageId: last.responseId,
            })),
            ...(context?.threadContext ? { threadContext: context.threadContext } : {}),
            ...(viewedChannelId !== undefined ? { viewedChannelId } : {}),
            ...(context?.timezone ? { timezone: context.timezone } : {}),
          },
        };
      });
    },
    async finishUnstartedResponse(tenantId, fence, now, refusal) {
      return mutate(tenantId, fence, now, async (run) => {
        const execution = run.execution;
        if (
          (!run.cancellationRequested && !refusal) ||
          !execution ||
          execution.responseId ||
          execution.generationCreatedAt != null ||
          execution.deliveryKey ||
          execution.enqueueAttemptedAt ||
          run.plan
        )
          throw new ChannelRunConflict('invalid_transition');
        const { apiKeyId, encryptedApiKey: _, ...unstarted } = execution;
        // The key first: a Response stored before it was deleted is then found.
        if (apiKeyId && ((await keyExists(apiKeyId)) || (await responseBinding(run))))
          throw new ChannelRunConflict('invalid_transition');
        return {
          state: 'delivering' as const,
          execution: { ...unstarted, protocol: 'responses' as const },
          snapshot: {
            ...(run.cancellationRequested
              ? { status: 'cancelled' as const }
              : { status: 'failed' as const, failureCode: refusal }),
            text: '',
            elapsedMs: Math.max(0, now - run.receivedAt),
          },
        };
      });
    },
    async recordInboundFile(tenantId, fence, entry, now) {
      return mutate(tenantId, fence, now, async (run) => {
        if (run.state !== 'queued' || run.execution || run.plan)
          throw new ChannelRunConflict('invalid_transition');
        const externalFileId =
          entry.kind === 'ingested' ? entry.file.externalFileId : entry.skipped.externalFileId;
        if (!run.admission.files?.some((ref) => ref.externalFileId === externalFileId))
          throw new ChannelRunConflict('invalid_transition');
        const current = run.inboundFiles ?? { ingested: [], skipped: [] };
        if (
          current.ingested.some((item) => item.externalFileId === externalFileId) ||
          current.skipped.some((item) => item.externalFileId === externalFileId)
        ) {
          return {};
        }
        if (entry.kind === 'ingested') {
          const charLimit = entry.limits?.contextCharLimit;
          let totalChars = entry.file.inlineText?.length ?? 0;
          let totalBytes = entry.file.bytes;
          for (const item of current.ingested) {
            totalChars += item.inlineText?.length ?? 0;
            totalBytes += item.bytes;
          }
          const maxFiles = Math.min(
            CHANNEL_INBOUND_MAX_FILES,
            entry.limits?.maxFiles != null && entry.limits.maxFiles > 0
              ? Math.trunc(entry.limits.maxFiles)
              : CHANNEL_INBOUND_MAX_FILES,
          );
          const maxTotalBytes = Math.min(
            CHANNEL_INBOUND_MAX_TOTAL_BYTES,
            entry.limits?.maxTotalBytes != null && entry.limits.maxTotalBytes > 0
              ? Math.trunc(entry.limits.maxTotalBytes)
              : CHANNEL_INBOUND_MAX_TOTAL_BYTES,
          );
          if (
            current.ingested.length >= maxFiles ||
            totalBytes > maxTotalBytes ||
            (entry.file.inlineText != null &&
              charLimit != null &&
              charLimit > 0 &&
              totalChars > charLimit)
          ) {
            return {
              inboundFiles: {
                ingested: current.ingested,
                skipped: [
                  ...current.skipped,
                  {
                    externalFileId: entry.file.externalFileId,
                    filename: entry.file.filename,
                    reason: 'total_limit' as const,
                  },
                ],
              },
            };
          }
          return {
            inboundFiles: {
              ingested: [...current.ingested, entry.file],
              skipped: current.skipped,
            },
          };
        }
        return {
          inboundFiles: {
            ingested: current.ingested,
            skipped: [...current.skipped, entry.skipped],
          },
        };
      });
    },
    async finishUnreadableInboundFiles(tenantId, fence, failureCode, now) {
      return mutate(tenantId, fence, now, async (run) => {
        const execution = run.execution;
        if (
          !execution ||
          execution.apiKeyId ||
          execution.responseId ||
          execution.generationCreatedAt != null ||
          execution.deliveryKey ||
          execution.enqueueAttemptedAt ||
          run.plan ||
          run.admission.input.trim().length > 0 ||
          !(run.admission.files?.length ?? 0) ||
          (run.inboundFiles?.ingested.length ?? 0) > 0
        )
          throw new ChannelRunConflict('invalid_transition');
        return {
          state: 'delivering' as const,
          execution: { ...execution, protocol: 'responses' as const },
          snapshot: {
            status: 'failed' as const,
            failureCode,
            text: '',
            elapsedMs: Math.max(0, now - run.receivedAt),
          },
        };
      });
    },
    async attachResponseCredential(tenantId, fence, credential, now) {
      return mutate(tenantId, fence, now, async (run) => {
        if (
          !run.execution ||
          !['queued', 'executing', 'requires_action'].includes(run.state) ||
          run.execution.deliveryKey ||
          run.execution.enqueueAttemptedAt ||
          !credential.apiKeyId ||
          !credential.encryptedApiKey ||
          run.cancellationRequested
        )
          throw new ChannelRunConflict('invalid_transition');
        if (run.execution.apiKeyId) {
          if (
            run.execution.apiKeyId !== credential.apiKeyId ||
            run.execution.encryptedApiKey !== credential.encryptedApiKey
          )
            throw new ChannelRunConflict('invalid_transition');
          return {};
        }
        return { execution: { ...run.execution, protocol: 'responses' as const, ...credential } };
      });
    },
    async bindResponse(tenantId, fence, responseId, now) {
      return mutate(tenantId, fence, now, async (run) => {
        const patch = await responseBinding(run, responseId);
        if (!patch) throw new ChannelRunConflict('invalid_transition');
        return patch;
      });
    },
    async recoverResponse(tenantId, fence, now) {
      if ((getTenantId() ?? '_') !== tenantId) throw new ChannelRunConflict('invalid_transition');
      return revise(tenantId, fence, now, async (run) => {
        if (
          run.execution?.protocol !== 'responses' ||
          !run.execution.apiKeyId ||
          run.execution.deliveryKey != null ||
          run.execution.enqueueAttemptedAt != null
        )
          throw new ChannelRunConflict('invalid_transition');
        return run.execution.responseId ? {} : responseBinding(run);
      });
    },
    async saveSnapshot(tenantId, fence, snapshot, now, generationCreatedAt) {
      return mutate(tenantId, fence, now, async (run) => {
        if (!run.execution) throw new ChannelRunConflict('invalid_transition');
        if (
          generationCreatedAt != null &&
          run.execution.generationCreatedAt != null &&
          generationCreatedAt !== run.execution.generationCreatedAt
        )
          throw new ChannelRunConflict('invalid_transition');
        return {
          ...snapshotPatch(run, run.privacy?.stopped ? withoutAnswer(snapshot) : snapshot),
          execution: {
            ...run.execution,
            ...(generationCreatedAt != null ? { generationCreatedAt } : {}),
          },
        };
      });
    },
    async savePlan(tenantId, fence, plan, now) {
      return mutate(tenantId, fence, now, async (run) => {
        assertNotStopped(run);
        if (run.plan) {
          if (digest(run.plan) !== digest(plan)) throw new ChannelRunConflict('invalid_transition');
          return {};
        }
        assertPlan(run, plan, limits.maxDeliveryParts);
        return {
          plan,
          receipts: plan.parts.map(({ operationId }) => ({
            operationId,
            outcome: 'planned',
            attempts: 0,
          })),
        };
      });
    },
    async planProgress(tenantId, fence, plan, now) {
      return mutate(tenantId, fence, now, async (run) => {
        assertPublic(run);
        const previous = run.progress;
        if (previous?.revision === plan.revision) {
          if (previous.text !== plan.text || previous.rendererVersion !== plan.rendererVersion)
            throw new ChannelRunConflict('invalid_transition');
          return {};
        }
        const writable =
          ['queued', 'executing', 'requires_action'].includes(run.state) ||
          (run.state === 'delivering' && Boolean(previous?.externalMessageKey));
        if (
          run.plan ||
          !writable ||
          plan.revision !== (previous?.revision ?? 0) + 1 ||
          (previous && previous.outcome !== 'confirmed')
        ) {
          throw new ChannelRunConflict('invalid_transition');
        }
        return {
          progress: {
            ...plan,
            outcome: 'planned',
            attempts: 0,
            ...(previous?.externalMessageKey
              ? { externalMessageKey: previous.externalMessageKey }
              : {}),
          },
        };
      });
    },
    async beginProgress(tenantId, fence, revision, now) {
      return mutate(tenantId, fence, now, async (run) => {
        assertPublic(run);
        const progress = run.progress;
        const writable =
          ['queued', 'executing', 'requires_action'].includes(run.state) ||
          (run.state === 'delivering' && Boolean(progress?.externalMessageKey));
        if (
          run.plan ||
          !writable ||
          !progress ||
          progress.revision !== revision ||
          !['planned', 'retryable'].includes(progress.outcome) ||
          (progress.retryAt ?? 0) > now
        )
          throw new ChannelRunConflict('invalid_transition');
        return { progress: { ...progress, outcome: 'inflight', attempts: progress.attempts + 1 } };
      });
    },
    async settleProgress(tenantId, fence, receipt, now) {
      return mutate(tenantId, fence, now, async (run) => {
        const previous = run.progress;
        if (
          previous &&
          previous.outcome !== 'inflight' &&
          ['confirmed', 'retryable', 'unknown', 'permanent_failure'].includes(receipt.outcome) &&
          previous.attempts === receipt.attempts &&
          previous.outcome === receipt.outcome &&
          digest({ ...previous, ...receipt }) === digest(previous)
        )
          return {};
        if (
          !previous ||
          previous.outcome !== 'inflight' ||
          previous.revision !== receipt.revision ||
          previous.attempts !== receipt.attempts ||
          !['confirmed', 'retryable', 'unknown', 'permanent_failure'].includes(receipt.outcome) ||
          (receipt.outcome === 'confirmed' && !receipt.externalMessageKey) ||
          (previous.externalMessageKey &&
            receipt.externalMessageKey &&
            previous.externalMessageKey !== receipt.externalMessageKey)
        ) {
          throw new ChannelRunConflict('invalid_transition');
        }
        return { progress: { ...previous, ...receipt } };
      });
    },
    async beginDelivery(tenantId, fence, operationId, now) {
      return mutate(tenantId, fence, now, async (run) => {
        assertPublic(run);
        if (!run.plan) throw new ChannelRunConflict('invalid_transition');
        assertPlan(run, run.plan, CHANNEL_DELIVERY_PARTS_HARD_MAX);
        if (hasPermanentDeliveryFailure(run)) throw new ChannelRunConflict('invalid_transition');
        const index = run.receipts.findIndex((receipt) => receipt.operationId === operationId);
        const receipt = run.receipts[index];
        if (
          !run.plan ||
          !receipt ||
          !['planned', 'retryable'].includes(receipt.outcome) ||
          (receipt.retryAt ?? 0) > now
        )
          throw new ChannelRunConflict('invalid_transition');
        if (
          run.receipts
            .slice(0, index)
            .some((prior, i) => run.plan?.parts[i].required && prior.outcome !== 'confirmed')
        )
          throw new ChannelRunConflict('delivery_incomplete');
        return {
          receipts: run.receipts.map((part) =>
            part.operationId === operationId
              ? { ...part, outcome: 'inflight' as const, attempts: part.attempts + 1 }
              : part,
          ),
        };
      });
    },
    async settleDelivery(tenantId, fence, receipt, now) {
      return mutate(tenantId, fence, now, async (run) => {
        const previous = run.receipts.find((part) => part.operationId === receipt.operationId);
        if (
          previous &&
          previous.outcome !== 'inflight' &&
          ['confirmed', 'retryable', 'unknown', 'permanent_failure'].includes(receipt.outcome) &&
          previous.attempts === receipt.attempts &&
          previous.outcome === receipt.outcome &&
          digest({ ...previous, ...receipt }) === digest(previous)
        )
          return {};
        if (
          !previous ||
          previous.outcome !== 'inflight' ||
          previous.attempts !== receipt.attempts ||
          !['confirmed', 'retryable', 'unknown', 'permanent_failure'].includes(receipt.outcome) ||
          (previous?.upload &&
            receipt.externalFileId &&
            previous.upload.fileId !== receipt.externalFileId)
        )
          throw new ChannelRunConflict('invalid_transition');
        assertDeliveryEvidence(run, receipt, previous);
        return {
          receipts: run.receipts.map((part) =>
            part.operationId === receipt.operationId ? { ...part, ...receipt } : part,
          ),
        };
      });
    },
    async beginPreview(tenantId, fence, now) {
      return mutate(tenantId, fence, now, async (run) => {
        assertPublic(run);
        const previous = run.preview;
        if (run.plan || run.state !== 'executing' || run.cancellationRequested)
          throw new ChannelRunConflict('invalid_transition');
        if (
          previous &&
          (previous.outcome !== 'retryable' ||
            (previous.retryAt ?? 0) > now ||
            previous.attempts >= PREVIEW_ATTEMPTS)
        )
          return {};
        return {
          preview: {
            rendererVersion: CHANNEL_PREVIEW_RENDERER,
            outcome: 'inflight',
            attempts: (previous?.attempts ?? 0) + 1,
          },
        };
      });
    },
    async settlePreview(tenantId, fence, receipt, now) {
      return mutate(tenantId, fence, now, async (run) => {
        const previous = run.preview;
        const outcomes = ['confirmed', 'retryable', 'unknown', 'permanent_failure'];
        if (
          previous &&
          previous.outcome !== 'inflight' &&
          outcomes.includes(receipt.outcome) &&
          previous.attempts === receipt.attempts &&
          digest({ ...previous, ...receipt }) === digest(previous)
        )
          return {};
        if (
          !previous ||
          previous.outcome !== 'inflight' ||
          previous.attempts !== receipt.attempts ||
          !outcomes.includes(receipt.outcome) ||
          (receipt.outcome === 'confirmed') !== Boolean(receipt.externalMessageKey) ||
          (receipt.outcome === 'retryable') !== (receipt.retryAt != null)
        )
          throw new ChannelRunConflict('invalid_transition');
        return { preview: { rendererVersion: previous.rendererVersion, ...receipt } };
      });
    },
    async reconcileProgress(tenantId, fence, receipt, now) {
      return mutate(tenantId, fence, now, async (run) => {
        if (run.progress?.revision !== receipt.revision || !receipt.externalMessageKey)
          throw new ChannelRunConflict('invalid_transition');
        assertReconciliation(run.progress, receipt);
        return {
          progress: {
            ...run.progress,
            outcome: 'confirmed' as const,
            externalMessageKey: receipt.externalMessageKey,
            retryAt: undefined,
            errorCode: undefined,
          },
        };
      });
    },
    async reconcileDelivery(tenantId, fence, receipt, now) {
      return mutate(tenantId, fence, now, async (run) => {
        const previous = run.receipts.find((part) => part.operationId === receipt.operationId);
        if (
          !run.plan?.parts.some((part) => part.operationId === receipt.operationId) ||
          receipt.outcome !== 'confirmed'
        )
          throw new ChannelRunConflict('invalid_transition');
        assertReconciliation(previous, receipt);
        assertDeliveryEvidence(run, receipt, previous);
        return {
          receipts: run.receipts.map((part) =>
            part.operationId === receipt.operationId
              ? {
                  ...part,
                  outcome: 'confirmed' as const,
                  externalMessageKey: receipt.externalMessageKey,
                  externalFileId: receipt.externalFileId,
                  retryAt: undefined,
                  errorCode: undefined,
                }
              : part,
          ),
        };
      });
    },
    async checkpointUpload(tenantId, fence, operationId, attempts, upload, now) {
      return mutate(tenantId, fence, now, async (run) => {
        assertPublic(run);
        if (!run.plan) throw new ChannelRunConflict('invalid_transition');
        assertPlan(run, run.plan, CHANNEL_DELIVERY_PARTS_HARD_MAX);
        const previous = run.receipts.find((part) => part.operationId === operationId);
        const part = run.plan?.parts.find((item) => item.operationId === operationId);
        if (
          !previous ||
          previous.outcome !== 'inflight' ||
          previous.attempts !== attempts ||
          part?.kind !== 'artifact' ||
          !upload.fileId ||
          !['allocated', 'uploaded'].includes(upload.stage) ||
          (previous.externalFileId != null && previous.externalFileId !== upload.fileId) ||
          (previous.upload &&
            (previous.upload.fileId !== upload.fileId ||
              (previous.upload.stage === 'uploaded' && upload.stage !== 'uploaded'))) ||
          (!previous.upload && upload.stage !== 'allocated')
        )
          throw new ChannelRunConflict('invalid_transition');
        return {
          receipts: run.receipts.map((item) =>
            item.operationId === operationId ? { ...item, upload } : item,
          ),
        };
      });
    },
    async commitDelivery(tenantId, fence, now) {
      await ensureIndexes();
      for (let attempt = 0; attempt < CONTENTION_ATTEMPTS; attempt++) {
        const existing = await runs()
          .findOne({
            tenantId,
            runId: fence.runId,
            state: { $in: ['delivered', 'failed', 'cancelled'] },
          })
          .read('primary')
          .lean();
        if (existing) {
          await runs().updateOne(
            { tenantId, runId: existing.runId, state: existing.state },
            { $unset: terminalUnset },
          );
          if (existing.execution) delete existing.execution.encryptedApiKey;
          delete existing.leaseOwner;
          return forgetIfDeleted(existing);
        }
        const run = await owned(tenantId, fence, now);
        assertPublic(run);
        const { runId, execution, privacy } = run;
        const laneId = laneOf(run.laneId);
        const state = deliveryDisposition(run, CHANNEL_DELIVERY_PARTS_HARD_MAX);
        // A posted answer is where its thread was when the person saw it; later ones stay the last.
        const moves =
          !privacy?.postedAt &&
          (state === 'delivered' || (state === 'cancelled' && (await leftReply(run))));
        const lastExternalMessageKey = run.admission.externalMessageKey;
        const lastDeliveredMessageKeys = deliveredLaneMessageKeys(run);
        const cursor = {
          conversationId: execution?.conversationId,
          responseId: execution?.responseId,
          lastExternalMessageKey,
          lastDeliveredMessageKeys,
          ...(execution?.viewedChannelId ? { lastViewedChannelId: execution.viewedChannelId } : {}),
        };
        const unset: Record<string, 1> = { activeRunId: 1 };
        if (moves && execution?.viewedChannelId === null) {
          unset.lastViewedChannelId = 1;
        }
        // The lane first: until the run has ended it still holds back its successors, and after
        // the lease expires it is claimed and committed again. Its receipts are all settled.
        const released = await lanes().updateOne(
          { tenantId, laneId, activeRunId: runId },
          {
            $unset: unset,
            ...(moves ? { $set: cursor } : {}),
            ...(privacy?.postedAt
              ? {
                  $push: {
                    lastDeliveredMessageKeys: {
                      $each: lastDeliveredMessageKeys,
                      $slice: -MAX_LANE_DELIVERED_KEYS,
                    },
                  },
                }
              : {}),
          },
        );
        if (
          released.matchedCount !== 1 &&
          !(await lanes().exists({ tenantId, laneId }).read('primary'))
        )
          throw new ChannelRunConflict('stale_fence');
        const result = await runs()
          .findOneAndUpdate(
            { ...predicate(tenantId, fence, now), ...unchanged(run) },
            {
              $set: {
                state,
                ...(hasPermanentDeliveryFailure(run)
                  ? { errorCode: 'delivery_permanent_failure' }
                  : {}),
                deliveredAt: now,
                leaseExpiresAt: 0,
              },
              $unset: terminalUnset,
            },
            { returnDocument: 'after' },
          )
          .lean();
        if (result) return forgetIfDeleted(result);
      }
      throw new Error('Channel run is contended');
    },
    async markAuthorityLost(tenantId, fence, now) {
      return mutate(tenantId, fence, now, async (run) => authorityLost(run, now));
    },
    async finishAuthorityLost(tenantId, fence, now) {
      const run = await owned(tenantId, fence, now);
      if (run.errorCode !== 'channel_authority_changed' || !run.cancellationRequested)
        throw new ChannelRunConflict('invalid_transition');
      await releaseLane(tenantId, run.laneId, run.runId);
      const filter = predicate(tenantId, fence, now);
      // A run that was stored while its account was erased must not stay as a cancelled one.
      if (await isChannelOwnerClosed(mongoose, ownerOf(tenantId, run.principal.userId))) {
        const removed = await runs().deleteOne(filter);
        if (removed.deletedCount !== 1) throw new ChannelRunConflict('stale_fence');
        return;
      }
      const ended = await runs()
        .findOneAndUpdate(
          filter,
          { $set: { state: 'cancelled', leaseExpiresAt: 0 }, $unset: terminalUnset },
          { returnDocument: 'after' },
        )
        .lean();
      if (!ended) throw new ChannelRunConflict('stale_fence');
      await forgetIfDeleted(ended);
    },
    async readActiveThread(scope, before) {
      const { tenantId, channelId } = scope;
      const laneId = laneKey(scope);
      const lane = await lanes().findOne({ tenantId, channelId, laneId }).lean();
      if (!lane?.activeRunId) return null;
      // A delayed event must never stop a later claim/generation, even if that
      // run's message was queued before the click. Recovery may conservatively
      // reject an old click after re-claim; the user can click Stop again.
      return runs()
        .findOne({
          tenantId,
          channelId,
          laneId: laneRuns(laneId),
          runId: lane.activeRunId,
          state: { $in: ['queued', 'executing', 'requires_action'] },
          claimCheckedAt: { $lte: before },
          receivedAt: { $lte: before },
        })
        .lean();
    },
    async observeThreadStop(scope, eventAt, observedAt) {
      if (!Number.isSafeInteger(eventAt) || eventAt <= 0 || !Number.isFinite(observedAt))
        throw new ChannelRunConflict('invalid_transition');
      const { tenantId, channelId } = scope;
      const owner = ownerOf(tenantId, scope.principal.userId);
      assertChannelOwner(owner);
      await ensureIndexes();
      const laneId = laneKey(scope);
      const scopeId = stopScopeKey(scope);
      const stopId = `stop:${scopeId}`;
      const eligible = (before: number) => ({
        tenantId,
        channelId,
        laneId: laneRuns(laneId),
        state: { $in: ['queued' as const, 'executing' as const, 'requires_action' as const] },
        claimCheckedAt: { $lte: before },
        receivedAt: { $lte: before },
      });
      // One document per thread and person holds the newest click, whichever lane it belongs to.
      // Earlier versions kept it on the lane itself, so the newest of both counts. They must not
      // find this document: they would take it for another lane's and drop a repeated click.
      const newest = async () => {
        const rows = await lanes()
          .find({ tenantId, channelId, 'stopObservation.scopeId': { $in: [stopId, scopeId] } })
          .read('primary')
          .lean();
        return rows
          .flatMap(({ laneId, stopObservation }) =>
            stopObservation ? [{ laneId, ...stopObservation }] : [],
          )
          .sort((a, b) => b.eventAt - a.eventAt)[0];
      };
      let observation = await newest();
      if (!observation || observation.eventAt < eventAt) {
        const before = Math.min(eventAt, observedAt);
        const lane = await lanes().findOne({ tenantId, channelId, laneId }).read('primary').lean();
        const run = lane?.activeRunId
          ? await runs()
              .findOne({ ...eligible(before), runId: lane.activeRunId })
              .read('primary')
              .lean()
          : null;
        // Persist even absence: a retried click must not acquire work admitted later.
        const stopObservation = {
          scopeId: stopId,
          eventAt,
          before,
          laneId,
          ...(run ? { runId: run.runId, epoch: run.leaseEpoch } : {}),
        };
        try {
          await repeated(() =>
            lanes().updateOne(
              {
                tenantId,
                laneId: stopId,
                $or: [{ stopObservation: null }, { 'stopObservation.eventAt': { $lt: eventAt } }],
              },
              {
                $set: { stopObservation, userId: owner.userId, unchecked: true },
                $setOnInsert: { channelId, nextSequence: 0 },
              },
              { upsert: true },
            ),
          );
        } catch (error) {
          // The row exists and still does not match: it holds this click, or a newer one.
          if (!isDuplicate(error)) throw error;
        }
        observation = await newest();
      }
      // This records an observation, not permission; the caller still checks live authority.
      if (await isChannelOwnerClosed(mongoose, owner)) {
        await eraseOwnerRows(tenantId, owner.userId);
        return null;
      }
      if (
        (await isChannelScopeClosed(mongoose, tenantId, channelId)) ||
        observation?.eventAt !== eventAt ||
        observation.laneId !== laneId ||
        !observation.runId ||
        observation.epoch == null
      )
        return null;
      const { runId, epoch, before } = observation;
      const run = await runs()
        .findOne({ ...eligible(before), runId, leaseEpoch: epoch })
        .read('primary')
        .lean();
      return run ? { run, before } : null;
    },
    async requestCancel(scope, runId, observed) {
      const { tenantId, channelId } = scope;
      if (
        observed &&
        (!Number.isSafeInteger(observed.epoch) ||
          observed.epoch < 0 ||
          !Number.isFinite(observed.before))
      )
        throw new ChannelRunConflict('invalid_transition');
      const result = await runs().updateOne(
        {
          tenantId,
          channelId,
          runId,
          laneId: laneRuns(laneKey(scope)),
          state: { $in: ['queued', 'executing', 'requires_action'] },
          ...(observed
            ? {
                leaseEpoch: observed.epoch,
                claimCheckedAt: { $lte: observed.before },
                receivedAt: { $lte: observed.before },
              }
            : {}),
        },
        { $set: { cancellationRequested: true } },
      );
      return result.matchedCount === 1;
    },
    async findDeliveredReply(scope, externalMessageKey) {
      const { tenantId, channelId } = scope;
      return runs()
        .findOne({
          tenantId,
          channelId,
          laneId: laneRuns(laneKey(scope)),
          state: 'delivered',
          receipts: { $elemMatch: { externalMessageKey, outcome: 'confirmed' } },
        })
        .lean();
    },
    async eraseLateRows(limit) {
      await ensureIndexes();
      const [late, routes] = await Promise.all([
        lanes().find({ unchecked: true }).limit(limit).read('primary').lean(),
        threads.find({ unchecked: true }).limit(limit).read('primary').lean(),
      ]);
      const owners = new Map<string, { tenantId: string; userId: string; ids: unknown[] }>();
      for (const { _id, tenantId, userId } of [...late, ...routes]) {
        const key = JSON.stringify([tenantId || '_', userId]);
        const owner = owners.get(key) ?? { tenantId: tenantId || '_', userId, ids: [] };
        owner.ids.push(_id);
        owners.set(key, owner);
      }
      for (const { tenantId, userId, ids } of owners.values()) {
        if (await isChannelOwnerClosed(mongoose, ownerOf(tenantId, userId))) {
          await eraseOwnerRows(tenantId, userId);
          continue;
        }
        for (const route of routes)
          if (route.pending && ids.includes(route._id)) await freeThread(route);
        // Stored before any deletion, which will then find the row by itself.
        const checked = { $unset: { unchecked: 1 } };
        await lanes().updateMany({ _id: { $in: ids }, userId }, checked);
        await threads.updateMany({ _id: { $in: ids }, userId }, checked);
      }
      await ensureLateIndexes();
      const connections = await eraseLateConnections(mongoose, limit);
      const feedback = await eraseLateFeedback(mongoose, limit);
      const more = connections || feedback;
      return more || late.length === limit || routes.length === limit;
    },
  };
}

import { createHash } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { Types } from 'mongoose';
import type { IndexedModel } from '~/utils/retry';
import { tenantStorage, SYSTEM_TENANT_ID } from '~/config/tenantContext';
import { createOptionalIndexGate } from '~/utils/gate';
import { collectionIndex } from '~/utils/retry';
import logger from '~/config/winston';

type Scope = { user: string; conversationId: string; tenantId?: string };
type Kind = 'messages' | 'conversations';
type Lane = {
  _id: string;
  epoch: number;
  ready: boolean;
  targets: Types.ObjectId[];
  conversationTargets?: Types.ObjectId[];
  bindings?: Record<string, Types.ObjectId>;
  user?: string;
  conversationId?: string;
  expiredAt?: Date;
};
type Target = {
  _id: Types.ObjectId;
  generationWriteEpoch?: number;
  messageId?: string;
  user?: string;
  conversationId?: string;
  tenantId?: string | null;
  expiredAt?: Date | null;
};

/**
 * A row reserved for one generation epoch. While `fresh` is true the row may still be
 * the content-free placeholder, so writers try to fill it first; a writer that stored
 * the row clears the flag, and the next save in the same generation reuses the
 * reservation without another round trip.
 */
export type GenerationTarget = { id: string; fresh: boolean };

export interface GenerationFenceStorage {
  /** Retry the same epoch after partial revocation. Older epochs never reopen a lane. */
  advance(scope: Scope, epoch: number): Promise<boolean>;
  /** Call before allowing a writer to address this physical row. */
  reserveConversation(scope: Scope, epoch: number): Promise<GenerationTarget | null>;
  reserveMessage(scope: Scope, epoch: number, messageId: string): Promise<GenerationTarget | null>;
}

/** A lane must outlive every generation that can still write through it: once it is
 * gone, a successor starts a new lane and no longer revokes the old rows. */
export const GENERATION_LANE_TTL_MS: number = 30 * 24 * 60 * 60 * 1000;
/** Placeholders and revocation tombstones only have to outlast an in-flight stamp. Every
 * later write by a revoked owner is checked against the lane or misses the missing row. */
export const GENERATION_PLACEHOLDER_TTL_MS: number = 24 * 60 * 60 * 1000;
const COLLECTION = 'generationWriteFences';
const placeholder = (id: Types.ObjectId) => `generation-reservation:${id.toHexString()}`;
const identityField = (kind: Kind) => (kind === 'messages' ? 'messageId' : 'conversationId');
const laneKey = ({ user, conversationId, tenantId }: Scope) =>
  JSON.stringify([tenantId ?? null, user, conversationId]);
const expiryGates = new WeakMap<object, () => Promise<void>>();

function duplicate(error: unknown): boolean {
  return typeof error === 'object' && error != null && 'code' in error && error.code === 11000;
}

/** A route gets its own mutable cell; detached saves inherit it, not another request's epoch. */
type Writes = {
  fence?: Scope & { epoch: number };
  targets?: Map<string, GenerationTarget>;
  checks?: Set<string>;
  claims?: Map<string, () => void>;
};
const writes = new AsyncLocalStorage<Writes>();
const cacheKey = (scope: Scope, epoch: number, kind: Kind, name: string) =>
  `${laneKey(scope)}|${epoch}|${kind}|${name}`;

const fenceLanes = (mongoose: typeof import('mongoose')) =>
  mongoose.connection.collection<Lane>(COLLECTION);

export const generationFenceIndex = (mongoose: typeof import('mongoose')): IndexedModel =>
  collectionIndex(
    `${COLLECTION}.expiredAt`,
    () => fenceLanes(mongoose),
    { expiredAt: 1 },
    { expireAfterSeconds: 0 },
  );

/**
 * No transaction: enrollment closes first, then each target is fenced, then admission opens.
 * Every fenced write filters on `{ _id, generationWriteEpoch }` and never upserts, so a row
 * a successor stamped (or that no longer exists) matches nothing; reservations a generation
 * already made are therefore reused from its write context instead of re-read.
 */
export function createGenerationFenceStorage(
  mongoose: typeof import('mongoose'),
): GenerationFenceStorage {
  const lanes = () => fenceLanes(mongoose);
  const rows = (kind: Kind) => mongoose.connection.collection<Target>(kind);
  const onInsert = (kind: Kind, _id: Types.ObjectId, tenantId?: string) => ({
    [identityField(kind)]: placeholder(_id),
    expiredAt: new Date(Date.now() + GENERATION_PLACEHOLDER_TTL_MS),
    ...(tenantId != null && { tenantId }),
  });

  async function ensureExpiration(): Promise<void> {
    const database = mongoose.connection.db;
    if (!database) throw new Error('Generation write fence unavailable');
    let ready = expiryGates.get(database);
    if (!ready) {
      ready = createOptionalIndexGate(() => generationFenceIndex(mongoose));
      expiryGates.set(database, ready);
    }
    await ready();
  }

  /** Returns the row after `$max`, or null when a later epoch already owns it. */
  async function stampRow(
    kind: Kind,
    _id: Types.ObjectId,
    epoch: number,
    tenantId?: string,
  ): Promise<Target | null> {
    const field = identityField(kind);
    const write = (upsert: boolean) =>
      rows(kind).findOneAndUpdate(
        { _id },
        { $max: { generationWriteEpoch: epoch }, $setOnInsert: onInsert(kind, _id, tenantId) },
        {
          upsert,
          returnDocument: 'after',
          projection: { generationWriteEpoch: 1, [field]: 1, user: 1, conversationId: 1 },
        },
      );
    const target = await write(true).catch((error: unknown) => {
      if (!duplicate(error)) throw error;
      return write(false);
    });
    if (!target) throw new Error('Generation write target disappeared');
    return target.generationWriteEpoch === epoch ? target : null;
  }

  async function stamp(
    kind: Kind,
    _id: Types.ObjectId,
    epoch: number,
    tenantId?: string,
  ): Promise<GenerationTarget | null> {
    const row = await stampRow(kind, _id, epoch, tenantId);
    return row && { id: _id.toHexString(), fresh: row[identityField(kind)] === placeholder(_id) };
  }

  /** One unordered batch per collection. A row stamped above `epoch` needs no check here:
   * that stamp followed a newer lane epoch, so the final ready CAS fails instead. */
  async function revoke(kind: Kind, ids: Types.ObjectId[], epoch: number, tenantId?: string) {
    if (ids.length === 0) return;
    const operations = () =>
      ids.map((_id) => ({
        updateOne: {
          filter: { _id },
          update: {
            $max: { generationWriteEpoch: epoch },
            $setOnInsert: onInsert(kind, _id, tenantId),
          },
          upsert: true,
        },
      }));
    const write = () =>
      // eslint-disable-next-line no-restricted-syntax -- Native rows addressed by enrolled _id; inserts carry the generation's own tenant, as the single-row stamp does.
      rows(kind).bulkWrite(operations(), { ordered: false });
    // A concurrent upsert of the same _id lost the insert race; the row exists now.
    await write().catch((error: unknown) => {
      if (!duplicate(error)) throw error;
      return write();
    });
  }

  /** The conversation row keeps its _id across turns. A stored one that still names this
   * conversation, stamped for the new epoch, is already this generation's reservation, so it
   * stays enrolled and bound. A placeholder or a renamed row is only revoked. */
  async function carry(
    scope: Scope,
    epoch: number,
    id: Types.ObjectId | undefined,
  ): Promise<GenerationTarget | false | undefined> {
    if (!id) return undefined;
    const row = await stampRow('conversations', id, epoch, scope.tenantId);
    if (!row) return false;
    if (row.conversationId !== scope.conversationId || row.user !== scope.user) return undefined;
    return { id: id.toHexString(), fresh: false };
  }

  return {
    async advance(scope, epoch) {
      if (!Number.isSafeInteger(epoch) || epoch < 1) throw new Error('Invalid generation epoch');
      const _id = laneKey(scope);
      const collection = lanes();
      // The TTL index only bounds storage; a failed or stalled build is retried by a later advance.
      ensureExpiration().catch((error: unknown) =>
        logger.warn('[generationFence] Lane expiry index unavailable', error),
      );
      const expiredAt = new Date(Date.now() + GENERATION_LANE_TTL_MS);
      // Do not clear the old targets when moving the epoch: a second takeover can
      // interrupt this one and must inherit anything that has not been revoked.
      const advance = (upsert: boolean) =>
        collection.findOneAndUpdate(
          { _id, epoch: { $lt: epoch } },
          {
            $set: { epoch, ready: false, expiredAt },
            $setOnInsert: {
              targets: [],
              user: scope.user,
              conversationId: scope.conversationId,
            },
          },
          { upsert, returnDocument: 'after' },
        );
      const lane = await advance(true).catch(async (error: unknown) => {
        if (!duplicate(error)) throw error;
        return (await advance(false)) ?? collection.findOne({ _id, epoch });
      });
      if (!lane) return false;
      if (lane.ready) return true;
      const bound = lane.bindings?.conversation;
      const conversations = lane.conversationTargets ?? [];
      const kept = bound && conversations.some((id) => id.equals(bound)) ? bound : undefined;
      // Missing rows get content-free tombstones at their reserved _ids. A
      // delayed reservation cannot recreate one below the revoked epoch.
      const [, , carried] = await Promise.all([
        revoke('messages', lane.targets, epoch, scope.tenantId),
        revoke(
          'conversations',
          conversations.filter((id) => !kept?.equals(id)),
          epoch,
          scope.tenantId,
        ),
        carry(scope, epoch, kept),
      ]);
      if (carried === false) return false;
      const result = await collection.updateOne(
        { _id, epoch, ready: false },
        {
          $set: {
            ready: true,
            targets: [],
            conversationTargets: carried && kept ? [kept] : [],
            bindings: carried && kept ? { conversation: kept } : {},
          },
        },
      );
      if (result.matchedCount === 1) {
        const store = writes.getStore();
        if (carried && store) {
          (store.targets ??= new Map()).set(
            cacheKey(scope, epoch, 'conversations', 'conversation'),
            carried,
          );
        }
        return true;
      }
      return (await collection.findOne({ _id, epoch, ready: true })) != null;
    },
    reserveConversation: (scope, epoch) => reserve(scope, epoch, 'conversations'),
    reserveMessage: (scope, epoch, messageId) => reserve(scope, epoch, 'messages', messageId),
  };

  async function reserve(
    scope: Scope,
    epoch: number,
    kind: Kind,
    messageId?: string,
  ): Promise<GenerationTarget | null> {
    const name =
      messageId == null ? 'conversation' : createHash('sha256').update(messageId).digest('hex');
    const store = writes.getStore();
    const key = cacheKey(scope, epoch, kind, name);
    const cached = store?.targets?.get(key);
    if (cached && !cached.fresh) return cached;
    const reserved = await (cached
      ? restamp(scope, epoch, kind, name, cached)
      : enroll(scope, epoch, kind, name, messageId));
    if (!reserved) {
      store?.targets?.delete(key);
      return null;
    }
    if (cached) {
      cached.fresh = reserved.fresh;
      return cached;
    }
    if (store) (store.targets ??= new Map()).set(key, reserved);
    return reserved;
  }

  /** A possible placeholder is re-stamped only while the lane still admits this epoch. */
  async function restamp(
    scope: Scope,
    epoch: number,
    kind: Kind,
    name: string,
    cached: GenerationTarget,
  ): Promise<GenerationTarget | null> {
    const id = new mongoose.Types.ObjectId(cached.id);
    const lane = await lanes().findOne(
      { _id: laneKey(scope), epoch, ready: true, [`bindings.${name}`]: id },
      { projection: { _id: 1 } },
    );
    return lane ? stamp(kind, id, epoch, scope.tenantId) : null;
  }

  async function enroll(
    scope: Scope,
    epoch: number,
    kind: Kind,
    name: string,
    messageId?: string,
  ): Promise<GenerationTarget | null> {
    const path = `bindings.${name}`;
    const collection = lanes();
    const filter = { _id: laneKey(scope), epoch, ready: true };
    const existing = await rows(kind).findOne(
      {
        user: scope.user,
        conversationId: scope.conversationId,
        ...(messageId != null && { messageId }),
        tenantId: scope.tenantId ?? null,
      },
      { projection: { _id: 1 } },
    );
    const candidate = existing?._id ?? new mongoose.Types.ObjectId();
    // The lane CAS orders enrollment before the stamp: a successor that moves the
    // epoch afterwards revokes this row, and one that moved it first rejects us here.
    const lane =
      (await collection.findOneAndUpdate(
        { ...filter, [path]: { $exists: false } },
        {
          $set: { [path]: candidate },
          $addToSet: { [kind === 'messages' ? 'targets' : 'conversationTargets']: candidate },
        },
        { returnDocument: 'after', projection: { [path]: 1 } },
      )) ?? (await collection.findOne(filter, { projection: { [path]: 1 } }));
    const id = lane?.bindings?.[name];
    return id ? stamp(kind, id, epoch, scope.tenantId) : null;
  }
}

/** Lane ids share the deletion journal's JSON-array prefix, so account and conversation
 * cleanup stay on the primary index. */
export async function clearGenerationFences(
  mongoose: typeof import('mongoose'),
  user: string,
  conversation: string | { $in: string[] } | undefined,
  tenant: string | null = tenantStorage.getStore()?.tenantId ?? null,
): Promise<void> {
  const collection = mongoose.connection.collection<Lane>(COLLECTION);
  if (tenant === SYSTEM_TENANT_ID) {
    await collection.deleteMany({
      user,
      ...(conversation !== undefined && { conversationId: conversation }),
    });
    return;
  }
  const conversations = typeof conversation === 'string' ? [conversation] : conversation?.$in;
  const groups = conversations?.map((id) => [tenant, user, id]) ?? [[tenant, user]];
  const ranges = groups.map((parts) => {
    // A whole conversation key is exact; a user prefix leaves the array open.
    if (parts.length === 3) return { _id: JSON.stringify(parts) };
    const prefix = JSON.stringify(parts).slice(0, -1) + ',';
    return { _id: { $gte: prefix, $lt: prefix + '￿' } };
  });
  if (ranges.length) await collection.deleteMany({ $or: ranges });
}

export function withGenerationWrites<T>(operation: () => T): T {
  return writes.run({}, operation);
}

export function bindGenerationWrites(scope: Scope, epoch: number): void {
  const current = writes.getStore();
  if (!current) throw new Error('Generation write context is unavailable');
  current.fence = { ...scope, epoch };
}

export function getGenerationWrites(): (Scope & { epoch: number }) | undefined {
  return writes.getStore()?.fence;
}

export function bindGenerationClaim(scope: Scope, assert: () => void): void {
  const store = writes.getStore();
  if (!store) throw new Error('Generation write context is unavailable');
  (store.claims ??= new Map()).set(laneKey(scope), assert);
}

export function assertGenerationClaim(scope: Scope): void {
  const claims = writes.getStore()?.claims;
  if (claims) claims.get(laneKey(scope))?.();
}

/**
 * Runs `check` once per key for the generation bound to this conversation and reuses its
 * success for the generation's later writes; a failure is never remembered. Outside a
 * bound generation, or for another conversation, it runs every time.
 */
export async function onceForGeneration(
  scope: Pick<Scope, 'user' | 'conversationId'>,
  name: string,
  check: () => Promise<void>,
): Promise<void> {
  const store = writes.getStore();
  const fence = store?.fence;
  if (!store || fence?.user !== scope.user || fence.conversationId !== scope.conversationId) {
    return check();
  }
  const key = `${laneKey(fence)}|${fence.epoch}|${name}`;
  if (store.checks?.has(key)) return;
  await check();
  (store.checks ??= new Set()).add(key);
}

/** Capture only the write scope, not the request's other async contexts. */
export function captureGenerationWrites<A extends unknown[], R>(
  operation: (...args: A) => R,
): (...args: A) => R {
  const scope = writes.getStore();
  return scope ? (...args) => writes.run(scope, () => operation(...args)) : operation;
}

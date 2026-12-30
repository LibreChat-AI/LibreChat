import { createHash } from 'node:crypto';
import type { ClientSession } from 'mongoose';
import type { ResponseOwner } from '~/models/response';
import {
  eraseChannelFeedbackForOwner,
  retainChannelFeedbackForOwner,
} from './channelFeedbackErasure';
import { getTenantId, runAsSystem, SYSTEM_TENANT_ID } from '~/config/tenantContext';
import { createResponseScopeModel } from '~/models/responseScope';
import { createStoredResponseModel } from '~/models/response';
import { eraseChannelRunText } from './channelRunErasure';
import { CONTENTION_ATTEMPTS } from '~/utils/contention';
import { eraseResponseTickets } from './responseTicket';
import { durableWrite } from '~/utils/durability';

/** Response-bound conversation IDs are immutable: jobs and checkpoints retain that identity.
 * An empty source scope is closed before replacement so delayed admission cannot orphan data. */
export function createResponseConversationReplacement(
  mongoose: typeof import('mongoose'),
): (owner: ResponseOwner, conversationId: string) => Promise<boolean> {
  return async (owner, conversationId) => {
    const records = createStoredResponseModel(mongoose);
    const scopes = createResponseScopeModel(mongoose);
    const key = responseScopeKeys(owner, conversationId)[1];
    await initializeResponseScopes(mongoose, [key]);
    for (let attempt = 0; attempt < CONTENTION_ATTEMPTS; attempt++) {
      const anchor = await scopes.findById(key).select('revision').read('primary').lean();
      if (!anchor) break;
      // A reservation inserts its row before it raises the revision. Either the row is found
      // here, or the raised revision keeps the scope open for another look.
      if (await records.exists({ ...responseOwnerFilter(owner), conversationId }).read('primary'))
        return false;
      const closed = await scopes.updateOne(
        { _id: key, revision: anchor.revision },
        { $set: { closed: true } },
      );
      if (closed.matchedCount === 1) return true;
    }
    throw new Error('Response conversation replacement is contended');
  };
}

/** Authorized missing-root recovery, restricted to one globally unique owner/conversation. */
export async function discoverResponseOwners(
  mongoose: typeof import('mongoose'),
  userId: string,
  conversationId: string,
): Promise<ResponseOwner[]> {
  return runAsSystem(async () => {
    const model = createStoredResponseModel(mongoose);
    const filter = { userId, conversationId };
    const [tenants, tenantless] = await Promise.all([
      model.distinct('tenantId', filter),
      model.exists({ ...filter, tenantId: { $in: [null, ''] } }),
    ]);
    const owners: ResponseOwner[] = tenants
      .filter((tenantId): tenantId is string => typeof tenantId === 'string' && tenantId !== '')
      .map((tenantId) => ({ userId, tenantId }));
    if (tenantless) owners.push({ userId });
    return owners;
  });
}

/**
 * Raises the scope's revision and, with a deadline, shortens the scope to it. `align` brings the
 * rows in line. It runs before the scope is shortened, so no stop in between leaves a row that
 * outlives its scope and that nothing looks for. The scope names the deadline before that, so
 * that the cleanup of a run whose row expires after such a stop still knows the reason. A row
 * that is admitted meanwhile raises the revision and causes another look; one that is admitted
 * later finds the new deadline.
 * Null when no scope matches `open`.
 */
export async function joinResponseScope(
  mongoose: typeof import('mongoose'),
  key: string,
  open: { closed?: boolean },
  deadline: Date | null | undefined,
  align: (expiredAt: Date) => Promise<void>,
  session?: ClientSession,
): Promise<{ expiredAt?: Date } | null> {
  const scopes = createResponseScopeModel(mongoose);
  const filter = { _id: key, ...open };
  for (let attempt = 0; attempt < CONTENTION_ATTEMPTS; attempt++) {
    let guard: { revision?: number } = {};
    if (deadline) {
      const current = await scopes
        .findOne(filter)
        .read('primary')
        .session(session ?? null)
        .lean();
      if (!current) return null;
      if (!current.expiredAt || current.expiredAt > deadline) {
        guard = { revision: current.revision };
        await scopes.updateOne(filter, { $min: { deadline } }, { session });
        await align(deadline);
      }
    }
    const scope = await scopes
      .findOneAndUpdate(
        { ...filter, ...guard },
        { $inc: { revision: 1 }, ...(deadline ? { $min: { expiredAt: deadline } } : {}) },
        { returnDocument: 'after', session },
      )
      .lean();
    if (!scope && guard.revision !== undefined) continue;
    if (scope?.expiredAt && guard.revision === undefined) await align(scope.expiredAt);
    return scope;
  }
  throw new Error('Response scope is contended');
}

export async function alignResponses(
  mongoose: typeof import('mongoose'),
  owner: ResponseOwner,
  conversationId: string,
  expiredAt: Date,
  session?: ClientSession,
): Promise<void> {
  await createStoredResponseModel(mongoose).updateMany(
    {
      ...responseOwnerFilter(owner),
      conversationId,
      $or: [{ expiredAt: null }, { expiredAt: { $gt: expiredAt } }],
    },
    { $set: { expiredAt } },
    { session },
  );
}

/** Retention intent is monotonic, like erasure: failed parent saves never reopen private data. */
export function createResponseRetention(
  mongoose: typeof import('mongoose'),
  session?: ClientSession,
): (owner: ResponseOwner, conversationId: string, expiredAt: Date) => Promise<void> {
  return async (owner, conversationId, expiredAt) => {
    if (!(expiredAt instanceof Date) || !Number.isFinite(expiredAt.getTime()))
      throw new TypeError('Invalid response expiration');
    const key = responseScopeKeys(owner, conversationId)[1];
    await initializeResponseScopes(mongoose, [key], session);
    const align = async (deadline: Date) => {
      await alignResponses(mongoose, owner, conversationId, deadline, session);
      await retainChannelFeedbackForOwner(mongoose, owner, conversationId, deadline, session);
    };
    if (!(await joinResponseScope(mongoose, key, {}, expiredAt, align, session)))
      throw new Error('Response retention scope unavailable');
  };
}

/** The tenant policy treats missing, null and empty tenant IDs as one partition. */
export function responseOwnerFilter(owner: ResponseOwner): {
  userId: string;
  tenantId: string | { $in: Array<null | string> };
} {
  return { userId: owner.userId, tenantId: owner.tenantId || { $in: [null, ''] } };
}

/** The same filter, refused for an owner outside the authenticated tenant. */
export function responseOwnerScope(owner: ResponseOwner): ReturnType<typeof responseOwnerFilter> {
  if (!owner.userId || owner.tenantId === '__SYSTEM__')
    throw new TypeError('Invalid response owner');
  const tenantId = getTenantId() || undefined;
  if (
    tenantId != null &&
    tenantId !== SYSTEM_TENANT_ID &&
    tenantId !== (owner.tenantId || undefined)
  )
    throw new TypeError('Response tenant does not match authenticated scope');
  return responseOwnerFilter(owner);
}

/** Account deletion removes the chats before it closes the owner's scope, because it can still be
 * cancelled then. A response whose row is still here may have written a new chat in between. */
async function eraseLateTurns(
  mongoose: typeof import('mongoose'),
  owner: ResponseOwner,
): Promise<void> {
  const ids = await createStoredResponseModel(mongoose)
    .distinct('conversationId', responseOwnerFilter(owner))
    .read('primary');
  for (let offset = 0; offset < ids.length; offset += 250) {
    const rows = {
      user: owner.userId,
      conversationId: { $in: ids.slice(offset, offset + 250) },
    };
    await mongoose.models.Message?.deleteMany(rows);
    await mongoose.models.Conversation?.deleteMany(rows);
  }
}

export async function eraseResponseRecords(
  mongoose: typeof import('mongoose'),
  owner: ResponseOwner,
  conversationIds?: readonly string[],
): Promise<void> {
  await eraseChannelFeedbackForOwner(mongoose, owner, conversationIds);
  // Tickets first: they name what a stopped publisher wrote, and the rows below find them again.
  await eraseResponseTickets(mongoose, owner, conversationIds);
  if (conversationIds) await eraseChannelRunText(mongoose, owner, conversationIds);
  else await eraseLateTurns(mongoose, owner);
  await createStoredResponseModel(mongoose).deleteMany({
    ...responseOwnerFilter(owner),
    ...(conversationIds ? { conversationId: { $in: conversationIds } } : {}),
  });
}

function scopeKey(owner: ResponseOwner, conversationId?: string): string {
  return createHash('sha256')
    .update(JSON.stringify([owner.tenantId || null, owner.userId, conversationId ?? null]))
    .digest('hex');
}

export function responseScopeKeys(owner: ResponseOwner, conversationId: string): string[] {
  return [scopeKey(owner), scopeKey(owner, conversationId)];
}

/** Create once: a delayed nontransactional upsert can replace newer state on some engines. */
async function seedScopes(
  mongoose: typeof import('mongoose'),
  keys: string[],
  closed: boolean,
  session?: ClientSession,
): Promise<void> {
  const model = createResponseScopeModel(mongoose);
  if (session?.inTransaction()) {
    // Preserve the caller's snapshot. Any error belongs to its transaction owner;
    // recovering a duplicate here could query an already-aborted transaction.
    for (const key of keys)
      await model.updateOne(
        { _id: key },
        { $setOnInsert: { closed, revision: 0 } },
        { upsert: true, session },
      );
    return;
  }
  // A supplied, inactive session retains its causal history but starts no transaction.
  const existing = await model
    .find({ _id: { $in: keys } })
    .select('_id')
    .read('primary')
    .session(session ?? null)
    .lean();
  const found = new Set(existing.map((row) => row._id));
  await createScopes(
    mongoose,
    keys.filter((key) => !found.has(key)),
    closed,
    session,
  );
}

async function createScopes(
  mongoose: typeof import('mongoose'),
  missing: string[],
  closed: boolean,
  session?: ClientSession,
): Promise<void> {
  if (!missing.length) return;
  const model = createResponseScopeModel(mongoose);
  if (mongoose.connection.db?.writeConcern?.w === 0)
    throw new Error('Response scope creation requires acknowledged writes');
  try {
    // eslint-disable-next-line no-restricted-syntax -- payload-free anchors hash the validated owner/tenant; insert-only creation never mutates an existing anchor.
    const created = await model.bulkWrite(
      missing.map((key) => ({ insertOne: { document: { _id: key, closed, revision: 0 } } })),
      { ordered: false, session },
    );
    if (created.insertedCount !== missing.length)
      throw new Error('Response scope creation was not acknowledged');
  } catch (error) {
    if (!(error instanceof mongoose.mongo.MongoBulkWriteError)) throw error;
    const errors = Array.isArray(error.writeErrors) ? error.writeErrors : [error.writeErrors];
    if (
      !errors.length ||
      errors.some((entry) => entry.code !== 11000) ||
      error.result.getWriteConcernError()
    )
      throw error;
    const present = await model
      .countDocuments({ _id: { $in: missing } })
      .read('primary')
      .session(session ?? null);
    if (present !== missing.length) throw error;
  }
}

/** Initializes only metadata; a late initializer can never reopen an erased scope. */
export async function initializeResponseScopes(
  mongoose: typeof import('mongoose'),
  keys: string[],
  session?: ClientSession,
): Promise<void> {
  const unique = [...new Set(keys)];
  for (let offset = 0; offset < unique.length; offset += 250)
    await seedScopes(mongoose, unique.slice(offset, offset + 250), false, session);
}

/** Whether the scopes of a new response are closed, and a way to create those it lacks. */
export async function readResponseScopes(
  mongoose: typeof import('mongoose'),
  owner: ResponseOwner,
  conversationId: string,
): Promise<{ closed: boolean; createMissing: () => Promise<void> }> {
  const keys = responseScopeKeys(owner, conversationId);
  const rows = await createResponseScopeModel(mongoose)
    .find({ _id: { $in: keys } })
    .select('closed expiredAt')
    .read('primary')
    .lean();
  const now = Date.now();
  const missing = keys.filter((key) => !rows.some((row) => row._id === key));
  return {
    closed: rows.some((row) => row.closed || (row.expiredAt && row.expiredAt.getTime() <= now)),
    createMissing: () => createScopes(mongoose, missing, false),
  };
}

export async function isResponseScopeClosed(
  mongoose: typeof import('mongoose'),
  owner: ResponseOwner,
  conversationId: string,
): Promise<boolean> {
  return (
    (await createResponseScopeModel(mongoose)
      .exists({
        _id: { $in: responseScopeKeys(owner, conversationId) },
        $or: [{ closed: true }, { expiredAt: { $lte: new Date() } }],
      })
      .read('primary')) != null
  );
}

/** When the responses of a conversation expire. Set before its chat learns of it. */
export async function readResponseDeadline(
  mongoose: typeof import('mongoose'),
  owner: ResponseOwner,
  conversationId: string,
): Promise<Date | undefined> {
  const scope = await createResponseScopeModel(mongoose)
    .findById(responseScopeKeys(owner, conversationId)[1])
    .select('expiredAt')
    .read('primary')
    .lean<{ expiredAt?: Date }>();
  return scope?.expiredAt;
}

/** Irreversible deletion intent. Ordinary retries complete erasure without readmitting work. */
export async function closeResponseScopes(
  mongoose: typeof import('mongoose'),
  owner: ResponseOwner,
  conversationIds?: string[],
): Promise<void> {
  const model = createResponseScopeModel(mongoose);
  const keys = [...new Set(conversationIds?.map((id) => scopeKey(owner, id)) ?? [scopeKey(owner)])];
  // Bound both creation and mutation independently of the number of conversations.
  for (let offset = 0; offset < keys.length; offset += 250) {
    const batch = keys.slice(offset, offset + 250);
    await seedScopes(mongoose, batch, true);
    const operations = batch.map((key) => ({
      updateOne: {
        filter: { _id: key },
        update: { $set: { closed: true } },
        upsert: false,
      },
    }));
    // eslint-disable-next-line no-restricted-syntax -- payload-free anchors use the validated tenant/owner scope hash and cannot be recreated by this mutation.
    const closed = await model.bulkWrite(operations, {
      ordered: false,
      writeConcern: durableWrite(mongoose),
    });
    if (closed.matchedCount !== batch.length)
      throw new Error('Response scope closure was not acknowledged');
  }
  await createStoredResponseModel(mongoose).updateMany(
    {
      ...responseOwnerFilter(owner),
      ...(conversationIds ? { conversationId: { $in: conversationIds } } : {}),
      status: { $in: ['queued', 'in_progress', 'requires_action', 'materializing'] },
      cancellationRequestedAt: { $exists: false },
      pendingTerminal: { $exists: false },
    },
    { $set: { cancellationRequestedAt: Date.now() } },
  );
}

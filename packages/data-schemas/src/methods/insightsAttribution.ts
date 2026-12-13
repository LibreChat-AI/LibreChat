import { MongoServerError } from 'mongodb';
import type { ClientSession, Model, QueryFilter } from 'mongoose';
import type { InsightsExclusion } from '~/models/insightsExclusion';
import type { TenantContext } from '~/config/tenantContext';
import type { IConversation } from '~/types/convo';
import type { IMessage } from '~/types/message';
import { createInsightsExclusionModel } from '~/models/insightsExclusion';
import { runAfterTransaction } from '~/utils/postCommit';
import { tenantStorage } from '~/config/tenantContext';
import { retryWithBackoff } from '~/utils/retry';
import logger from '~/config/winston';

export type InsightsRecordIdentity = {
  conversationId?: string;
  user?: string | { toString(): string };
  tenantId?: string;
};

type ConversationRoot = {
  conversationId: string;
  user: string;
  tenantId?: string;
  initial_agent_id?: string | null;
  subagentThread?: object | null;
  isTemporary?: boolean | null;
  agent_id?: unknown;
};

type RootOptions = { preview?: boolean; session?: ClientSession; maxTimeMS?: number };

export function insightsIdentityKey(record: InsightsRecordIdentity): string {
  return JSON.stringify([record.tenantId ?? null, record.conversationId, record.user?.toString()]);
}

/** Empty means never counted (no agent, sub-agent thread, temporary chat); null means a
 *  legacy conversation without `initial_agent_id`. */
function hintFor(
  conversation: Partial<Record<'isTemporary' | 'initial_agent_id', unknown>>,
): string | null {
  if (
    Object.prototype.hasOwnProperty.call(conversation, 'subagentThread') ||
    conversation.isTemporary === true
  ) {
    return '';
  }
  if (!Object.prototype.hasOwnProperty.call(conversation, 'initial_agent_id')) return null;
  return typeof conversation.initial_agent_id === 'string' ? conversation.initial_agent_id : '';
}

async function readRoots(
  mongoose: typeof import('mongoose'),
  records: readonly InsightsRecordIdentity[],
  { preview = false, session, maxTimeMS }: RootOptions = {},
): Promise<Map<string, string | null>> {
  const Conversation = mongoose.models.Conversation as Model<IConversation> | undefined;
  const identities = new Map<string, InsightsRecordIdentity>();
  for (const record of records) {
    if (!record.conversationId || !record.user?.toString()) continue;
    identities.set(insightsIdentityKey(record), record);
  }
  const roots = new Map<string, string | null>();
  if (!Conversation || identities.size === 0) return roots;
  const conversations = await Conversation.find(
    {
      $or: [...identities.values()].map(({ conversationId, user, tenantId }) => ({
        conversationId,
        user: user?.toString(),
        tenantId: tenantId ?? { $exists: false },
      })),
    },
    {
      _id: 0,
      conversationId: 1,
      user: 1,
      tenantId: 1,
      initial_agent_id: 1,
      subagentThread: 1,
      isTemporary: 1,
      agent_id: 1,
    },
    { ...(maxTimeMS != null && { maxTimeMS }) },
  )
    .session(session ?? null)
    .lean<ConversationRoot[]>();
  for (const conversation of conversations) {
    const { agent_id } = conversation;
    const legacy = typeof agent_id === 'string' && agent_id.trim() !== '' ? agent_id : null;
    roots.set(
      insightsIdentityKey(conversation),
      hintFor(conversation) ?? (preview ? legacy : null),
    );
  }
  return roots;
}

export async function resolveInsightsAttributions(
  mongoose: typeof import('mongoose'),
  records: readonly InsightsRecordIdentity[],
  options: Omit<RootOptions, 'session'> = {},
): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  for (const [key, hint] of await readRoots(mongoose, records, options)) {
    if (hint != null) result.set(key, hint);
  }
  return result;
}

type Turn = {
  hints: Map<string, string>;
  legacy: Set<string>;
  pending: Set<string>;
};

const turns = new WeakMap<TenantContext, Turn>();

function getTurn(): Turn {
  const context = tenantStorage.getStore();
  const turn = (context && turns.get(context)) ?? {
    hints: new Map(),
    legacy: new Set(),
    pending: new Set(),
  };
  if (context?.userId) turns.set(context, turn);
  return turn;
}

function remember({ hints, legacy }: Turn, key: string, hint: string | null): void {
  if (hint == null) legacy.add(key);
  else if (!hints.has(key)) hints.set(key, hint);
}

export function rememberInsightsRoot(conversation: IConversation | null): IConversation | null {
  if (!conversation) return conversation;
  remember(getTurn(), insightsIdentityKey(conversation), hintFor(conversation));
  delete conversation.initial_agent_id;
  return conversation;
}

async function markForRepair(
  mongoose: typeof import('mongoose'),
  records: readonly InsightsRecordIdentity[],
): Promise<void> {
  const chats = records.flatMap(({ conversationId, user, tenantId }) =>
    typeof conversationId === 'string' && user != null
      ? [{ conversationId, user: user.toString(), tenantId: tenantId ?? { $exists: false } }]
      : [],
  );
  if (chats.length === 0) return;
  await (mongoose.models.Conversation as Model<IConversation>)
    .updateMany({ $or: chats }, { $set: { insightsRepair: true } }, { timestamps: false })
    .catch((error: unknown) =>
      logger.error('[lookupInsightsAttributions] Failed to mark chats for repair', error),
    );
}

export async function lookupInsightsAttributions(
  mongoose: typeof import('mongoose'),
  records: readonly InsightsRecordIdentity[],
  session?: ClientSession,
): Promise<{ fresh: boolean; hints: Map<string, string> }> {
  const turn = getTurn();
  const { hints, legacy } = turn;
  const isLegacy = (record: InsightsRecordIdentity) => legacy.has(insightsIdentityKey(record));
  const missing = records.filter((record) => !hints.has(insightsIdentityKey(record)));
  const unread = missing.filter((record) => !isLegacy(record));
  try {
    const read = await readRoots(mongoose, unread, { session });
    const publish = (target: Turn) => {
      for (const [key, hint] of read) remember(target, key, hint);
    };
    if (session?.inTransaction()) {
      const local = { ...turn, hints: new Map(hints), legacy: new Set(legacy) };
      publish(local);
      await runAfterTransaction(session, async () => publish(turn));
      const unknown = (record: InsightsRecordIdentity) =>
        local.legacy.has(insightsIdentityKey(record));
      return { fresh: !missing.some(unknown), hints: local.hints };
    }
    publish(turn);
    return { fresh: !missing.some(isLegacy), hints };
  } catch (error) {
    logger.error('[lookupInsightsAttributions] Failed to read Insights attribution', error);
    await markForRepair(mongoose, unread);
    return { fresh: false, hints };
  }
}

export async function withInsightsAttribution<
  T extends InsightsRecordIdentity & { insightsAgentId?: string },
>(
  mongoose: typeof import('mongoose'),
  records: readonly T[],
  session?: ClientSession,
): Promise<Array<Omit<T, 'insightsAgentId'> & { insightsAgentId?: string }>> {
  const { hints } = await lookupInsightsAttributions(mongoose, records, session);
  return records.map((record) => {
    const { insightsAgentId: _hint, ...fields } = record;
    const hint = hints.get(insightsIdentityKey(record));
    return { ...fields, ...(hint !== undefined && { insightsAgentId: hint }) };
  });
}

async function storeAttribution(
  mongoose: typeof import('mongoose'),
  { conversationId, user, tenantId }: { conversationId: string; user: string; tenantId?: string },
  hint: string,
  { created, session }: { created?: boolean; session?: ClientSession },
): Promise<void> {
  const filter = {
    conversationId,
    user,
    tenantId: tenantId ?? { $exists: false },
    insightsAgentId: created ? { $exists: false } : { $ne: hint },
  };
  const update = { $set: { insightsAgentId: hint } };
  /** Transactions store the owner as an ObjectId. */
  const models = [
    mongoose.models.Message,
    ...(mongoose.isValidObjectId(user) ? [mongoose.models.Transaction] : []),
  ].filter((model) => model != null);
  if (session) {
    for (const model of models) {
      await model.updateMany(filter, update, { timestamps: false, session });
    }
    return;
  }
  await Promise.all(
    models.map((model) =>
      retryWithBackoff(
        async () => model.updateMany(filter, update, { timestamps: false }),
        `updateMany(${model.modelName})`,
      ),
    ),
  );
}

export function isUnmigratedInsightsChat(conversationId: string, user: string): boolean {
  for (const key of getTurn().legacy) {
    const [, chat, owner] = JSON.parse(key) as [string | null, string, string];
    if (chat === conversationId && owner === user) return true;
  }
  return false;
}

export async function syncInsightsAttribution(
  mongoose: typeof import('mongoose'),
  saved: Record<string, unknown>,
  {
    created,
    converted,
    session,
  }: { created?: boolean; converted?: boolean; session?: ClientSession },
): Promise<void> {
  const { conversationId, user, tenantId } = saved;
  if (typeof conversationId !== 'string' || typeof user !== 'string') return;
  const identity = { conversationId, user, ...(typeof tenantId === 'string' && { tenantId }) };
  const { hints, pending } = getTurn();
  const key = insightsIdentityKey(identity);
  const repairing = saved.insightsRepair === true;
  const hint = hintFor(saved);
  if (hint == null) return;
  if (!created && !converted && !repairing && !hints.get(key) && !pending.has(key)) return;
  const unneeded = created && hint === '';
  const stamp = { created: created || (repairing && hint !== '') };
  const Conversation = mongoose.models.Conversation as Model<IConversation>;
  const chat = { conversationId, user, tenantId: identity.tenantId ?? { $exists: false } };
  const mark = (insightsRepair: boolean, options: { session?: ClientSession } = {}) =>
    Conversation.updateOne(
      chat,
      insightsRepair ? { $set: { insightsRepair } } : { $unset: { insightsRepair: 1 } },
      { timestamps: false, ...options },
    );
  if (session?.inTransaction()) {
    if (!unneeded) await storeAttribution(mongoose, identity, hint, { ...stamp, session });
    if (repairing) await mark(false, { session });
    return runAfterTransaction(session, async () => {
      hints.set(key, hint);
      pending.delete(key);
      if (!created || unneeded) return;
      await storeAttribution(mongoose, identity, hint, stamp).catch(async (error: unknown) => {
        logger.error(
          '[syncInsightsAttribution] Failed to attribute records saved meanwhile',
          error,
        );
        await mark(true).catch((markError: unknown) =>
          logger.error('[syncInsightsAttribution] Failed to mark the chat for repair', markError),
        );
      });
    });
  }
  hints.set(key, hint);
  if (unneeded) return;
  pending.add(key);
  try {
    await storeAttribution(mongoose, identity, hint, stamp);
    pending.delete(key);
    if (repairing) {
      await mark(false).catch((markError: unknown) =>
        logger.error('[syncInsightsAttribution] Failed to clear the repair mark', markError),
      );
    }
  } catch (error) {
    logger.error('[syncInsightsAttribution] Failed to attribute Insights records', error);
    await mark(true).catch((markError: unknown) =>
      logger.error('[syncInsightsAttribution] Failed to mark the chat for repair', markError),
    );
  }
}

type ExcludedChat = { conversationId: string; user: string; tenantId?: string };
export type ExcludedPair = Pick<ExcludedChat, 'conversationId' | 'user'>;
type ExclusionMarker = ExcludedChat & Pick<InsightsExclusion, 'unfinished'>;

const exclusionOf = ({ conversationId, user, tenantId }: ExcludedChat) => ({
  conversationId,
  user,
  tenantId: tenantId ?? { $exists: false },
});

export async function excludeFromInsights(
  mongoose: typeof import('mongoose'),
  chat: ExcludedChat,
  session?: ClientSession,
): Promise<boolean> {
  const Exclusion = createInsightsExclusionModel(mongoose);
  const hold = async () =>
    Exclusion.updateOne(
      exclusionOf(chat),
      { $inc: { holders: 1 }, $setOnInsert: { createdAt: new Date(), unfinished: true } },
      { upsert: true, session },
    );
  const { upsertedCount } = await hold().catch((error: unknown) => {
    if (!(error instanceof MongoServerError) || error.code !== 11000) throw error;
    return hold();
  });
  return upsertedCount > 0;
}

export async function confirmExclusion(
  mongoose: typeof import('mongoose'),
  chat: ExcludedChat,
  session?: ClientSession,
): Promise<void> {
  const Exclusion = createInsightsExclusionModel(mongoose);
  try {
    await Exclusion.updateOne(exclusionOf(chat), { $unset: { unfinished: 1 } }, { session });
  } catch (error) {
    if (session) throw error;
    logger.error('[confirmExclusion] Failed to confirm the exclusion of a temporary chat', error);
  }
}

export async function includeInInsights(
  mongoose: typeof import('mongoose'),
  chat: ExcludedChat,
  session?: ClientSession,
): Promise<void> {
  const Exclusion = createInsightsExclusionModel(mongoose);
  await Exclusion.updateOne(
    { ...exclusionOf(chat), holders: { $gt: 0 } },
    { $inc: { holders: -1 } },
    { session },
  );
  const converted = await (mongoose.models.Conversation as Model<IConversation>)
    .exists({
      conversationId: chat.conversationId,
      user: chat.user,
      tenantId: chat.tenantId ?? { $exists: false },
      isTemporary: true,
    })
    .session(session ?? null);
  if (converted) return;
  await Exclusion.deleteOne({ ...exclusionOf(chat), holders: { $lte: 0 } }, { session });
}

export async function releaseExclusions(
  mongoose: typeof import('mongoose'),
  chats: ExcludedChat[],
): Promise<void> {
  if (chats.length === 0) return;
  await createInsightsExclusionModel(mongoose).deleteMany({ $or: chats.map(exclusionOf) });
}

export async function findExclusions(
  mongoose: typeof import('mongoose'),
  chats: ExcludedChat[],
): Promise<string[]> {
  if (chats.length === 0) return [];
  const markers = await createInsightsExclusionModel(mongoose)
    .find({ $or: chats.map(exclusionOf) }, { _id: 0, conversationId: 1 })
    .lean<ExcludedPair[]>();
  return markers.map(({ conversationId }) => conversationId);
}

async function confirmUnfinished(
  mongoose: typeof import('mongoose'),
  scope: QueryFilter<InsightsExclusion>,
  markers: ExclusionMarker[],
): Promise<Set<string>> {
  const unfinished = markers.filter((marker) => marker.unfinished);
  if (unfinished.length === 0) return new Set();
  const Exclusion = createInsightsExclusionModel(mongoose);
  const match = { ...scope, $or: unfinished.map(exclusionOf) };
  await Exclusion.updateMany(match, { $unset: { unfinished: 1 } });
  const kept = await Exclusion.find(match, {
    _id: 0,
    conversationId: 1,
    user: 1,
    tenantId: 1,
  }).lean<ExcludedChat[]>();
  return new Set(kept.map(insightsIdentityKey));
}

type WrittenRecord = InsightsRecordIdentity & { insightsAgentId?: unknown };

function chatsOf(records: readonly WrittenRecord[]): Map<string, ExcludedChat> {
  const chats = new Map<string, ExcludedChat>();
  for (const { conversationId, user, tenantId } of records) {
    if (!conversationId || user == null) continue;
    const chat = { conversationId, user: user.toString(), ...(tenantId != null && { tenantId }) };
    chats.set(insightsIdentityKey(chat), chat);
  }
  return chats;
}

async function clearTemporaryRecords(
  mongoose: typeof import('mongoose'),
  records: readonly WrittenRecord[],
  session?: ClientSession,
): Promise<void> {
  const chats = chatsOf(
    records.filter(
      ({ insightsAgentId }) => typeof insightsAgentId === 'string' && insightsAgentId !== '',
    ),
  );
  if (chats.size === 0) return;
  const fields = { _id: 0, conversationId: 1, user: 1, tenantId: 1 };
  await runAfterTransaction(session, async () => {
    try {
      const marked = await createInsightsExclusionModel(mongoose)
        .find({ $or: [...chats.values()].map(exclusionOf) }, { ...fields, unfinished: 1 })
        .lean<ExclusionMarker[]>();
      if (marked.length === 0) return;
      const live = await (mongoose.models.Conversation as Model<IConversation>)
        .find({ $or: marked.map(exclusionOf) }, { ...fields, isTemporary: 1 })
        .lean<Array<ExcludedChat & Pick<IConversation, 'isTemporary'>>>();
      const temporary = new Map(
        live.map((chat) => [insightsIdentityKey(chat), chat.isTemporary === true]),
      );
      const excluded = marked.filter((chat) => temporary.get(insightsIdentityKey(chat)) !== false);
      const held = await confirmUnfinished(mongoose, {}, excluded);
      const { hints } = getTurn();
      for (const chat of excluded) {
        const key = insightsIdentityKey(chat);
        if (chat.unfinished && !held.has(key)) continue;
        hints.set(key, '');
        await storeAttribution(mongoose, chat, '', {});
      }
    } catch (error) {
      logger.error('[clearTemporaryRecords] Failed to clear a temporary chat', error);
    }
  });
}

const isAttributed = ({ insightsAgentId }: WrittenRecord): boolean =>
  typeof insightsAgentId === 'string';

export async function settleRecords(
  mongoose: typeof import('mongoose'),
  records: readonly WrittenRecord[],
  session?: ClientSession,
): Promise<void> {
  const settled = records.filter(isAttributed);
  const early = chatsOf(records.filter((record) => !isAttributed(record)));
  if (early.size > 0 && !session?.inTransaction()) {
    const { hints } = await lookupInsightsAttributions(mongoose, [...early.values()]);
    for (const [key, chat] of early) {
      const insightsAgentId = hints.get(key);
      if (!insightsAgentId) continue;
      try {
        await storeAttribution(mongoose, chat, insightsAgentId, { created: true });
        settled.push({ ...chat, insightsAgentId });
      } catch (error) {
        logger.error('[settleRecords] Failed to attribute a record', error);
        await markForRepair(mongoose, [chat]);
      }
    }
  }
  await clearTemporaryRecords(mongoose, settled, session);
}

const exclusionBatchSize = 1000;

export async function clearExcludedRecords(
  mongoose: typeof import('mongoose'),
  tenant: QueryFilter<IConversation>,
  reported: Partial<Record<'Message' | 'Transaction', QueryFilter<IMessage>>>,
): Promise<ExcludedPair[]> {
  const Exclusion = createInsightsExclusionModel(mongoose);
  const fields = { _id: 0, conversationId: 1, user: 1, tenantId: 1, unfinished: 1 };
  const marked = await Exclusion.find(tenant, fields)
    .limit(exclusionBatchSize + 1)
    .lean<ExclusionMarker[]>();
  const pending = new Map<string, ExcludedPair>();
  const clear = async (markers: ExclusionMarker[]) => {
    if (markers.length === 0) return;
    const pairs = markers.map(({ conversationId, user }) => ({ conversationId, user }));
    const live = await (mongoose.models.Conversation as Model<IConversation>)
      .find({ ...tenant, $or: pairs }, { _id: 0, conversationId: 1, user: 1, isTemporary: 1 })
      .lean<Array<Pick<IConversation, 'conversationId' | 'user' | 'isTemporary'>>>();
    const temporary = new Map(
      live.map(({ conversationId, user, isTemporary }) => [
        JSON.stringify([conversationId, user]),
        isTemporary === true,
      ]),
    );
    const excluded: ExclusionMarker[] = [];
    markers.forEach((marker, index) => {
      const pair = pairs[index];
      const key = JSON.stringify([pair.conversationId, pair.user]);
      const converted = temporary.get(key);
      if (converted === false) {
        pending.set(key, pair);
        return;
      }
      excluded.push(marker);
    });
    const held = await confirmUnfinished(mongoose, tenant, excluded);
    const cleared = excluded
      .filter((marker) => !marker.unfinished || held.has(insightsIdentityKey(marker)))
      .map(({ conversationId, user }) => ({ conversationId, user }));
    if (cleared.length === 0) return;
    const owned = cleared.filter(({ user }) => mongoose.isValidObjectId(user));
    const counted = { ...tenant, insightsAgentId: { $nin: ['', null] } };
    const update = { $set: { insightsAgentId: '' } };
    await mongoose.models.Message.updateMany(
      { ...counted, $or: cleared.map(({ conversationId, user }) => ({ conversationId, user })) },
      update,
      { timestamps: false },
    );
    if (owned.length === 0) return;
    await mongoose.models.Transaction.updateMany(
      {
        ...counted,
        $or: owned.map(({ conversationId, user }) => ({
          conversationId,
          user: new mongoose.Types.ObjectId(user),
        })),
      },
      update,
      { timestamps: false },
    );
  };
  if (marked.length <= exclusionBatchSize) {
    await clear(marked);
    return [...pending.values()];
  }
  const check = async (conversationIds: string[]) => {
    if (conversationIds.length === 0) return;
    const inReport = { ...tenant, conversationId: { $in: conversationIds } };
    await clear(await Exclusion.find(inReport, fields).lean<ExclusionMarker[]>());
  };
  for (const [name, match] of Object.entries(reported)) {
    let batch: string[] = [];
    const conversations = mongoose.models[name]
      .aggregate<{ _id: unknown }>([{ $match: match }, { $group: { _id: '$conversationId' } }])
      .cursor({ batchSize: exclusionBatchSize });
    for await (const { _id } of conversations) {
      if (typeof _id === 'string') batch.push(_id);
      if (batch.length < exclusionBatchSize) continue;
      await check(batch);
      batch = [];
    }
    await check(batch);
  }
  return [...pending.values()];
}

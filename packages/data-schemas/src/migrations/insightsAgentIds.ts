import { Types } from 'mongoose';
import { MongoServerError } from 'mongodb';
import type { AnyBulkWriteOperation, Collection, Document, IndexSpecification } from 'mongodb';
import type { Model, Schema } from 'mongoose';
import type { InsightsRecordIdentity } from '~/methods/insightsAttribution';
import type { InsightsExclusion } from '~/models/insightsExclusion';
import { resolveInsightsAttributions, insightsIdentityKey } from '~/methods/insightsAttribution';
import { createInsightsExclusionModel } from '~/models/insightsExclusion';
import { createResourceLockMethods } from '~/methods/resourceLock';
import { createResourceLockModel } from '~/models/resourceLock';
import { runAsSystem } from '~/config/tenantContext';
import { buildIndexWithRetry } from '~/utils/retry';
import { withStoredLease } from '~/utils/lease';
import logger from '~/config/winston';

const STARTUP_PROBE_MAX_TIME_MS = 5_000;
const STARTUP_PROBE_BATCH_SIZE = 1_000;
const MAX_TIME_EXPIRED = 50;

type IndexedRecord = InsightsRecordIdentity & {
  _id: Types.ObjectId;
  insightsAgentId?: string | null;
};
type BatchResult = { processed: number; updated: number; nextAfter?: string };

type InsightsBackfillOptions = {
  /** Run `conversations` first: it gives legacy agent conversations a fixed root agent, which
   *  the message and transaction passes then copy onto their records. */
  collection: 'conversations' | 'messages' | 'transactions';
  after?: string;
  batchSize: number;
  apply?: boolean;
};

const mergeLockKey = 'insights-exclusion-merge';

async function mergeDuplicate(
  exclusions: Model<InsightsExclusion>,
  kept: Types.ObjectId,
  id: Types.ObjectId,
): Promise<Types.ObjectId> {
  const moved = `merged.${id.toString()}`;
  for (;;) {
    const [duplicate, target] = await Promise.all([
      exclusions.findById(id).lean(),
      exclusions.findById(kept, { merged: 1 }).lean<{ merged?: Record<string, number> } | null>(),
    ]);
    if (!target) return id;
    const before = target.merged?.[id.toString()];
    const holders = duplicate?.holders ?? 0;
    const confirmed = duplicate != null && duplicate.unfinished !== true;
    if (holders !== (before ?? 0) || confirmed) {
      const { matchedCount } = await exclusions.updateOne(
        { _id: kept, [moved]: before ?? { $exists: false } },
        {
          $inc: { holders: holders - (before ?? 0) },
          $set: { [moved]: holders },
          ...(confirmed && { $unset: { unfinished: '' } }),
        },
        { strict: false, strictQuery: false },
      );
      if (matchedCount === 0) continue;
    }
    if (!duplicate) return kept;
    const { deletedCount } = await exclusions.deleteOne({
      _id: id,
      holders: duplicate.holders ?? null,
      unfinished: duplicate.unfinished ?? null,
    });
    if (deletedCount > 0) return kept;
  }
}

async function mergeExclusions(
  exclusions: Model<InsightsExclusion>,
  fence: () => Promise<void>,
): Promise<void> {
  const duplicates = exclusions
    .aggregate<{ ids: Types.ObjectId[] }>([
      { $sort: { _id: 1 } },
      {
        $group: {
          _id: { conversationId: '$conversationId', user: '$user', tenantId: '$tenantId' },
          ids: { $push: '$_id' },
        },
      },
      { $match: { 'ids.1': { $exists: true } } },
    ])
    .cursor();
  for await (const { ids } of duplicates) {
    await fence();
    let [kept] = ids;
    for (const id of ids.slice(1)) {
      kept = await mergeDuplicate(exclusions, kept, id);
    }
  }
}

const insightsModels = (mongoose: typeof import('mongoose')) => {
  const { Message, Transaction } = mongoose.models;
  return { exclusions: createInsightsExclusionModel(mongoose), Message, Transaction };
};

const insightsIndexes = (schema: Schema) =>
  schema.indexes().flatMap(([, { name }]) => (name?.startsWith('insights_') ? [name] : []));

async function missingIndexes(
  mongoose: typeof import('mongoose'),
  name: string,
  schema: Schema,
  options: { maxTimeMS?: number } = {},
): Promise<string[]> {
  const indexes = await mongoose.connection
    .db!.collection(name)
    .indexes(options)
    .catch((error: { codeName?: string }) => {
      if (error?.codeName === 'NamespaceNotFound') return [];
      throw error;
    });
  return insightsIndexes(schema).filter(
    (indexName) => !indexes.some((index) => index.name === indexName),
  );
}

export async function findMissingInsightsIndexes(
  mongoose: typeof import('mongoose'),
): Promise<string[]> {
  const missing: string[] = [];
  for (const { schema, collection } of Object.values(insightsModels(mongoose))) {
    const names = await missingIndexes(mongoose, collection.name, schema);
    missing.push(...names.map((indexName) => `${collection.name}.${indexName}`));
  }
  return missing;
}

export async function createInsightsIndexes(mongoose: typeof import('mongoose')): Promise<void> {
  const models = insightsModels(mongoose);
  createResourceLockModel(mongoose);
  await withStoredLease(
    createResourceLockMethods(mongoose),
    mergeLockKey,
    (fence) => mergeExclusions(models.exclusions, fence),
    {
      busy: () =>
        new Error('Another Insights migration is merging exclusions. Run it again once it ends.'),
      unavailable: (cause?: unknown) => {
        throw Object.assign(new Error('The Insights migration lock is unavailable'), { cause });
      },
      releaseFailure: () =>
        logger.warn('[InsightsMigration] Could not release the exclusion merge lock'),
    },
  );
  for (const { schema, collection } of Object.values(models)) {
    for (const [keys, { name, sparse, unique }] of schema.indexes()) {
      if (!name?.startsWith('insights_')) continue;
      await buildIndexWithRetry(
        () =>
          collection.createIndex(keys as IndexSpecification, {
            name,
            ...(sparse && { sparse }),
            ...(unique && { unique: true }),
          }),
        `createIndex(${collection.name}.${name})`,
      );
    }
  }
}

export async function backfillInsightsAttribution(
  mongoose: typeof import('mongoose'),
  options: InsightsBackfillOptions,
): Promise<BatchResult> {
  if (!Number.isInteger(options.batchSize) || options.batchSize < 1) {
    throw new Error('Insights backfill batchSize must be a positive integer');
  }
  if (options.after && !mongoose.Types.ObjectId.isValid(options.after)) {
    throw new Error('Insights backfill cursor must be an ObjectId');
  }
  const db = mongoose.connection.db;
  if (!db) throw new Error('Insights backfill requires a database connection');
  if (options.collection === 'conversations') {
    return backfillLegacyRootAgents(db, options);
  }
  const collection = db.collection<IndexedRecord>(options.collection);
  const records = await collection
    .find(options.after ? { _id: { $gt: new mongoose.Types.ObjectId(options.after) } } : {}, {
      projection: { _id: 1, conversationId: 1, user: 1, tenantId: 1, insightsAgentId: 1 },
    })
    .sort({ _id: 1 })
    .limit(options.batchSize)
    .toArray();
  const attributions = await runAsSystem(async () =>
    resolveInsightsAttributions(mongoose, records, { preview: options.apply !== true }),
  );
  const operations: AnyBulkWriteOperation<IndexedRecord>[] = [];
  for (const record of records) {
    const hint = attributions.get(insightsIdentityKey(record));
    if (hint === undefined || hint === record.insightsAgentId) continue;
    operations.push({
      updateOne: {
        filter: {
          _id: record._id,
          conversationId: record.conversationId ?? { $exists: false },
          user: record.user ?? { $exists: false },
          tenantId: record.tenantId ?? { $exists: false },
          insightsAgentId: record.insightsAgentId ?? null,
        },
        update: { $set: { insightsAgentId: hint } },
      },
    });
  }
  return finishBatch(collection, records, operations, options);
}

type LegacyConversation = { _id: Types.ObjectId; agent_id?: unknown; initial_agent_id?: unknown };

/** Legacy agent conversations predate `initial_agent_id`; their root is their current agent. */
async function backfillLegacyRootAgents(
  db: NonNullable<(typeof import('mongoose'))['connection']['db']>,
  options: InsightsBackfillOptions,
): Promise<BatchResult> {
  const collection = db.collection<LegacyConversation>('conversations');
  const conversations = await collection
    .find(
      {
        ...(options.after && { _id: { $gt: new Types.ObjectId(options.after) } }),
        initial_agent_id: { $exists: false },
      },
      { projection: { _id: 1, agent_id: 1 } },
    )
    .sort({ _id: 1 })
    .limit(options.batchSize)
    .toArray();
  const operations: AnyBulkWriteOperation<LegacyConversation>[] = [];
  for (const conversation of conversations) {
    const agentId = conversation.agent_id;
    if (typeof agentId !== 'string' || agentId.trim() === '') continue;
    operations.push({
      updateOne: {
        filter: { _id: conversation._id, initial_agent_id: { $exists: false }, agent_id: agentId },
        update: { $set: { initial_agent_id: agentId } },
      },
    });
  }
  return finishBatch(collection, conversations, operations, options);
}

async function finishBatch<T extends Document>(
  collection: Collection<T>,
  documents: Array<{ _id: Types.ObjectId }>,
  operations: AnyBulkWriteOperation<T>[],
  options: InsightsBackfillOptions,
): Promise<BatchResult> {
  const result =
    options.apply && operations.length > 0
      ? // eslint-disable-next-line no-restricted-syntax
        await collection.bulkWrite(operations, { ordered: false })
      : undefined;
  return {
    processed: documents.length,
    updated: result?.modifiedCount ?? operations.length,
    ...(documents.length === options.batchSize && {
      nextAfter: documents[documents.length - 1]?._id.toString(),
    }),
  };
}

const startProbe = () => {
  const deadline = Date.now() + STARTUP_PROBE_MAX_TIME_MS;
  return () => Math.max(1, deadline - Date.now());
};

async function lacksIndex(
  mongoose: typeof import('mongoose'),
  name: string,
  schema: Schema,
  remaining: () => number,
): Promise<boolean> {
  const missing = await missingIndexes(mongoose, name, schema, { maxTimeMS: remaining() });
  if (missing.length === 0) return false;
  const stored = await mongoose.connection
    .db!.collection(name)
    .findOne({}, { projection: { _id: 1 }, maxTimeMS: remaining() });
  return stored != null;
}

async function needsBackfill(
  mongoose: typeof import('mongoose'),
  { schema, collection: { name } }: Model<Document>,
): Promise<boolean | null> {
  const remaining = startProbe();
  if (await lacksIndex(mongoose, name, schema, remaining)) return true;
  const collection = mongoose.connection.db!.collection(name);
  const tenants: unknown[] = await collection.distinct('tenantId', {}, { maxTimeMS: remaining() });
  const belongToAgent = async (records: InsightsRecordIdentity[]) => {
    const maxTimeMS = remaining();
    const attributions = await runAsSystem(async () =>
      resolveInsightsAttributions(mongoose, records, { preview: true, maxTimeMS }),
    );
    return [...attributions.values()].some((agentId) => agentId !== '');
  };
  const unattributed = collection
    .find<InsightsRecordIdentity>(
      { tenantId: { $in: [null, ...tenants] }, insightsAgentId: null },
      {
        projection: { _id: 0, conversationId: 1, user: 1, tenantId: 1 },
        batchSize: STARTUP_PROBE_BATCH_SIZE,
        maxTimeMS: remaining(),
      },
    )
    .sort({ createdAt: -1 });
  let batch: InsightsRecordIdentity[] = [];
  for await (const record of unattributed) {
    batch.push(record);
    if (batch.length < STARTUP_PROBE_BATCH_SIZE) continue;
    if (await belongToAgent(batch)) return true;
    if (remaining() === 1) return null;
    batch = [];
  }
  return belongToAgent(batch);
}

export async function warnOnUnbackfilledInsights(
  mongoose: typeof import('mongoose'),
): Promise<void> {
  const settle = async (probe: Promise<boolean | null>) =>
    probe.catch((error: unknown) => {
      if (error instanceof MongoServerError && error.code === MAX_TIME_EXPIRED) return null;
      logger.error('[InsightsMigration] Failed to check the Insights migration:', error);
      return false;
    });
  const { exclusions, Message, Transaction } = insightsModels(mongoose);
  const { schema, collection } = exclusions;
  const pending = await Promise.all([
    settle(needsBackfill(mongoose, Message)),
    settle(needsBackfill(mongoose, Transaction)),
    settle(lacksIndex(mongoose, collection.name, schema, startProbe())),
  ]);
  if (pending.includes(true)) {
    logger.warn(
      '[InsightsMigration] Some messages or usage lack their stored agent or its index; agent reports leave them out until you run: npm run migrate:insights',
    );
  } else if (pending.includes(null)) {
    logger.warn(
      '[InsightsMigration] The startup check ran out of time, so some messages or usage may lack their stored agent; to check them all, run: npm run migrate:insights:dry-run',
    );
  }
}

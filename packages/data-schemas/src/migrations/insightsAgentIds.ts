import { Types } from 'mongoose';
import type { AnyBulkWriteOperation, Collection, Document, IndexSpecification } from 'mongodb';
import type { InsightsRecordIdentity } from '~/methods/insightsAttribution';
import { resolveInsightsAttributions, insightsIdentityKey } from '~/methods/insightsAttribution';
import { createInsightsExclusionModel } from '~/models/insightsExclusion';
import { runAsSystem } from '~/config/tenantContext';
import { buildIndexWithRetry } from '~/utils/retry';
import logger from '~/config/winston';

const STARTUP_PROBE_MAX_TIME_MS = 5_000;
const STARTUP_PROBE_BATCH_SIZE = 1_000;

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

export async function createInsightsIndexes(mongoose: typeof import('mongoose')): Promise<void> {
  const { Message, Transaction } = mongoose.models;
  const models = [createInsightsExclusionModel(mongoose), Message, Transaction];
  for (const { schema, collection } of models) {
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

async function needsBackfill(
  mongoose: typeof import('mongoose'),
  name: 'messages' | 'transactions',
): Promise<boolean | null> {
  const collection = mongoose.connection.db!.collection(name);
  const indexes = await collection.indexes().catch((error: { codeName?: string }) => {
    if (error?.codeName === 'NamespaceNotFound') return null;
    throw error;
  });
  if (indexes == null) return false;
  if (!indexes.some((index) => index.name === 'insights_root_period')) {
    return (await collection.findOne({}, { projection: { _id: 1 } })) != null;
  }
  const bounded = { maxTimeMS: STARTUP_PROBE_MAX_TIME_MS };
  const tenants: unknown[] = await collection.distinct('tenantId', {}, bounded);
  const deadline = Date.now() + STARTUP_PROBE_MAX_TIME_MS;
  const belongToAgent = async (records: InsightsRecordIdentity[]) => {
    const maxTimeMS = Math.max(1, deadline - Date.now());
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
        ...bounded,
      },
    )
    .sort({ createdAt: -1 });
  let batch: InsightsRecordIdentity[] = [];
  for await (const record of unattributed) {
    batch.push(record);
    if (batch.length < STARTUP_PROBE_BATCH_SIZE) continue;
    if (await belongToAgent(batch)) return true;
    if (Date.now() >= deadline) return null;
    batch = [];
  }
  return belongToAgent(batch);
}

export async function warnOnUnbackfilledInsights(
  mongoose: typeof import('mongoose'),
): Promise<void> {
  try {
    const pending = await Promise.all([
      needsBackfill(mongoose, 'messages'),
      needsBackfill(mongoose, 'transactions'),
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
  } catch (error) {
    logger.error('[InsightsMigration] Failed to check the Insights migration:', error);
  }
}

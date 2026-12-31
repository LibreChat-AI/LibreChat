import type { AnyBulkWriteOperation, Model, Types } from 'mongoose';
import type {
  ISkillDeletion,
  ISkillDeletionDocument,
  ISkillUploadIntent,
  ISkillUploadIntentDocument,
} from '~/types/skillDeletion';
import type { ISkillFile, ISkillFileDocument } from '~/types/skill';
import type { ISkillDocument } from '~/types/skill';
import { tenantSafeBulkWrite } from '~/utils/tenantBulkWrite';
import { runAsSystem } from '~/config/tenantContext';
import logger from '~/config/winston';

type SkillRow = ISkillDocument & { _id: Types.ObjectId };
const LEGACY_BACKFILL_BATCH_SIZE = 100;
const pendingCleanupFilter = {
  $or: [
    { state: { $ne: 'committed' as const } },
    { state: 'committed' as const, cleanedAt: { $exists: false } },
  ],
};
type LegacyBlob = {
  skillId: string;
  author: string;
  fileId: string;
  storageKey: string;
  tenantId: string;
  kind: 'intent' | 'file';
};
type IntentInput = {
  skillId: string;
  author: string;
  fileId: string;
  source: string;
  storageKey: string;
  tenantId?: string;
  writerId: string;
};

async function* cleanupCursorBatches<Row>(
  cursor: { next: () => Promise<Row | null>; close: () => Promise<void> },
  batchSize: number,
): AsyncGenerator<Row[]> {
  try {
    if (!Number.isInteger(batchSize) || batchSize < 1)
      throw new Error('Invalid cleanup batch size');
    let batch: Row[] = [];
    for (let row = await cursor.next(); row != null; row = await cursor.next()) {
      batch.push(row);
      if (batch.length === batchSize) {
        yield batch;
        batch = [];
      }
    }
    if (batch.length > 0) yield batch;
  } finally {
    await cursor.close();
  }
}

export type StoppedSkillUploadRecovery =
  | { status: 'missing' | 'changed' }
  | { status: 'recovered'; state: 'committed' | 'abandoned' };

export type StoppedSkillUploadCleanupHoldRecovery =
  | { status: 'missing' | 'changed' }
  | { status: 'recovered'; cleanup: boolean };

export interface SkillLifecycleMethods {
  beginSkillDeletion: (id: string) => Promise<ISkillDeletion | null>;
  getSkillDeletion: (id: string) => Promise<ISkillDeletion | null>;
  discoverUnjournaledDeletions: (limit?: number) => Promise<number>;
  listPendingSkillDeletions: (limit?: number) => Promise<ISkillDeletion[]>;
  listSkillDeletionTombstones: (limit?: number) => Promise<ISkillDeletion[]>;
  noteSkillDeletionAttempt: (skillId: string | Types.ObjectId) => Promise<void>;
  claimSkillDeletion: (
    skillId: string | Types.ObjectId,
    owner: string,
    leaseMs: number,
  ) => Promise<boolean>;
  refreshSkillDeletionClaim: (
    skillId: string | Types.ObjectId,
    owner: string,
    leaseMs: number,
  ) => Promise<boolean>;
  releaseSkillDeletionClaim: (skillId: string | Types.ObjectId, owner: string) => Promise<void>;
  completeSkillDeletion: (skillId: string | Types.ObjectId, owner: string) => Promise<boolean>;
  reopenSkillDeletion: (skillId: string | Types.ObjectId) => Promise<void>;
  scheduleSkillDeletionRecheck: (
    skillId: string | Types.ObjectId,
    owner: string,
    delayMs: number,
  ) => Promise<boolean>;
  reserveSkillUploadIntent: (input: IntentInput) => Promise<ISkillUploadIntent>;
  transitionSkillUploadIntent: (
    fileId: string,
    writerId: string,
    from: ISkillUploadIntent['state'],
    to: ISkillUploadIntent['state'],
    recoverFiles?: boolean,
  ) => Promise<boolean>;
  listSkillUploadIntents: (
    skillId: string | Types.ObjectId,
    options?: { cleanupOnly?: boolean },
  ) => Promise<ISkillUploadIntent[]>;
  iterateSkillCleanupFiles: (skillId: string, batchSize: number) => AsyncIterable<ISkillFile[]>;
  iterateSkillCleanupIntents: (
    skillId: string,
    batchSize: number,
  ) => AsyncIterable<ISkillUploadIntent[]>;
  hasInFlightSkillUploads: (skillId: string) => Promise<boolean>;
  listExistingSkillFileIds: (skillId: string, fileIds: string[]) => Promise<string[]>;
  getSkillUploadIntent: (fileId: string) => Promise<ISkillUploadIntent | null>;
  recoverStoppedSkillUploadIntent: (
    fileId: string,
    expectedWriterId: string,
  ) => Promise<StoppedSkillUploadRecovery>;
  finishSkillUploadCleanupHold: (
    fileId: string,
    owner: string,
    cleanup: boolean,
  ) => Promise<boolean>;
  recoverStoppedSkillUploadCleanupHold: (
    fileId: string,
    expectedOwner: string,
  ) => Promise<StoppedSkillUploadCleanupHoldRecovery>;
  listAbandonedSkillUploadIntents: (limit?: number) => Promise<ISkillUploadIntent[]>;
  deleteUserSkillUploadIntents: (userId: string) => Promise<void>;
  claimAbandonedSkillUploadIntent: (
    fileId: string,
    owner: string,
    leaseMs: number,
  ) => Promise<boolean>;
  refreshAbandonedSkillUploadIntentClaim: (
    fileId: string,
    owner: string,
    leaseMs: number,
  ) => Promise<boolean>;
  noteAbandonedSkillUploadIntentAttempt: (fileId: string) => Promise<void>;
  releaseAbandonedSkillUploadIntentClaim: (fileId: string, owner: string) => Promise<void>;
  ownsLegacySkillBlob: (blob: LegacyBlob) => Promise<boolean>;
  stopSkillUploadCleanup: (fileId: string, owner: string) => Promise<boolean>;
  skillFileExistsForIntent: (skillId: string, fileId: string) => Promise<boolean>;
  markSkillUploadIntentCleaned: (fileId: string) => Promise<void>;
  queueCommittedSkillUploadCleanup: (fileId: string) => Promise<void>;
  scheduleAbandonedSkillUploadIntentRecheck: (
    fileId: string,
    owner: string,
    delayMs: number,
  ) => Promise<boolean>;
}

/** Every file writer publishes a count from the primary. Mixing deltas with recounts
 * would count a concurrent insert twice if its parent update arrived last. */
export async function publishSkillFiles(
  mongoose: typeof import('mongoose'),
  skillId: string | Types.ObjectId,
  version?: number,
  repairOnly = false,
): Promise<void> {
  const Skill = mongoose.models.Skill as Model<ISkillDocument>;
  const File = mongoose.models.SkillFile as Model<ISkillFileDocument>;
  let retry = true;
  for (;;) {
    let previous: number | undefined;
    if (version == null || repairOnly) {
      const parent = await Skill.findById(skillId)
        .read('primary')
        .select('version fileCount')
        .lean();
      if (!parent) return;
      version = parent.version;
      previous = parent.fileCount;
    }
    try {
      const fileCount = await File.countDocuments({ skillId }).read('primary');
      if (repairOnly && previous === fileCount) return;
      const updated = await Skill.findOneAndUpdate(
        { _id: skillId, version: version ?? null },
        { $set: { fileCount }, $inc: { version: 1 } },
        { projection: { _id: 1 } },
      ).lean();
      if (updated) return;
    } catch (error) {
      if (!retry) throw error;
      retry = false;
    }
    // A concurrent edit or a lost reply invalidates the count we just read.
    version = undefined;
  }
}

/** Durable bookkeeping only. Provider effects are owned by the API-layer cleanup worker. */
export function createSkillLifecycleMethods(
  mongoose: typeof import('mongoose'),
): SkillLifecycleMethods {
  // createMethods may be constructed before createModels (for example in
  // server bootstrap and tests). Resolve models at call time, not here.
  const skillModel = () => mongoose.models.Skill as Model<ISkillDocument>;
  const skillFileModel = () => mongoose.models.SkillFile as Model<ISkillFileDocument>;
  const deletionModel = () => mongoose.models.SkillDeletion as Model<ISkillDeletionDocument>;
  const intentModel = () => mongoose.models.SkillUploadIntent as Model<ISkillUploadIntentDocument>;

  async function beginSkillDeletion(id: string): Promise<ISkillDeletion | null> {
    const skillId = new mongoose.Types.ObjectId(id);
    const skill = (await skillModel()
      .findOneAndUpdate(
        { _id: skillId, deletingAt: { $exists: false } },
        // The reserved name cannot be created through Skill validation. Moving
        // it in the same write as the deletion mark releases the public name
        // under the existing unique index, without an index migration.
        { $set: { name: `__deleted__${id}`, deletingAt: new Date(), deletionNeedsJournal: true } },
        { returnDocument: 'after' },
      )
      .lean()) as SkillRow | null;
    const existing = skill ?? ((await skillModel().findById(skillId).lean()) as SkillRow | null);
    if (!existing?.deletingAt) return null;
    // The parent was resolved under the caller's tenant scope above. Preserve
    // its tenant on the journal even when a legacy caller has no ALS context.
    const journal = (await runAsSystem(async () =>
      deletionModel()
        .findOneAndUpdate(
          { skillId },
          {
            $setOnInsert: {
              skillId,
              author: existing.author,
              tenantId: existing.tenantId,
              startedAt: existing.deletingAt,
            },
          },
          { upsert: true, returnDocument: 'after' },
        )
        .lean(),
    )) as ISkillDeletion;
    if (existing.deletionNeedsJournal) {
      // The marker also covers crashes after the journal insert but before
      // every legacy file has a durable blob reference.
      let writes: AnyBulkWriteOperation[] = [];
      for await (const file of skillFileModel().find({ skillId }).select('-content').cursor()) {
        writes.push({
          updateOne: {
            filter: {
              fileId: file.file_id,
              ...(file.tenantId ? { tenantId: file.tenantId } : {}),
            },
            update: {
              $setOnInsert: {
                skillId,
                fileId: file.file_id,
                source: file.source,
                storageKey: file.storageKey ?? file.filepath,
                author: file.author,
                writerId: 'legacy-backfill',
                state: 'committed',
              },
            },
            upsert: true,
          },
        });
        if (writes.length === LEGACY_BACKFILL_BATCH_SIZE) {
          await tenantSafeBulkWrite(intentModel(), writes, { ordered: false });
          writes = [];
        }
      }
      if (writes.length > 0) {
        await tenantSafeBulkWrite(intentModel(), writes, { ordered: false });
      }
      await skillModel().updateOne(
        { _id: skillId, deletionNeedsJournal: true },
        { $unset: { deletionNeedsJournal: '' } },
      );
    }
    return journal;
  }

  async function getSkillDeletion(id: string): Promise<ISkillDeletion | null> {
    return (await deletionModel()
      .findOne({ skillId: new mongoose.Types.ObjectId(id) })
      .lean()) as ISkillDeletion | null;
  }

  /** Repairs the mark/outbox crash gap without requiring a MongoDB transaction. */
  async function discoverUnjournaledDeletions(limit = 100): Promise<number> {
    let count = 0;
    const pending = await skillModel()
      .find({ deletionNeedsJournal: true })
      .sort({ deletionJournalAttemptAt: 1, deletingAt: 1 })
      .limit(limit)
      .select('_id')
      .lean();
    for (const skill of pending) {
      await skillModel().updateOne(
        { _id: skill._id, deletionNeedsJournal: true },
        { $set: { deletionJournalAttemptAt: new Date() } },
      );
      try {
        await beginSkillDeletion(skill._id.toString());
        count++;
      } catch {
        // Keep the marker and rotate this Skill behind other pending backfills.
        logger.warn(`[skill deletion] Journal backfill deferred for ${skill._id}`);
      }
    }
    return count;
  }

  async function listPendingSkillDeletions(limit = 100): Promise<ISkillDeletion[]> {
    return (await deletionModel()
      .find({ completedAt: { $exists: false } })
      .sort({ updatedAt: 1 })
      .limit(limit)
      .lean()) as ISkillDeletion[];
  }

  async function listSkillDeletionTombstones(limit = 100): Promise<ISkillDeletion[]> {
    const now = new Date();
    return (await deletionModel()
      .find({
        $and: [
          { $or: [{ claimExpiresAt: { $exists: false } }, { claimExpiresAt: { $lte: now } }] },
          {
            $or: [
              { completedAt: { $exists: false } },
              { nextCheckAt: { $exists: false } },
              { nextCheckAt: { $lte: now } },
            ],
          },
        ],
      })
      .sort({ lastAttemptAt: 1, startedAt: 1 })
      .limit(limit)
      .lean()) as ISkillDeletion[];
  }

  async function noteSkillDeletionAttempt(skillId: string | Types.ObjectId): Promise<void> {
    await deletionModel().updateOne({ skillId }, { $set: { lastAttemptAt: new Date() } });
  }

  async function claimSkillDeletion(
    skillId: string | Types.ObjectId,
    owner: string,
    leaseMs: number,
  ): Promise<boolean> {
    const now = new Date();
    const result = await deletionModel().updateOne(
      {
        skillId,
        $and: [
          {
            $or: [
              { claimExpiresAt: { $exists: false } },
              { claimExpiresAt: { $lte: now } },
              { claimOwner: owner },
            ],
          },
          {
            $or: [
              { completedAt: { $exists: false } },
              { nextCheckAt: { $exists: false } },
              { nextCheckAt: { $lte: now } },
            ],
          },
        ],
      },
      { $set: { claimOwner: owner, claimExpiresAt: new Date(now.getTime() + leaseMs) } },
    );
    return result.matchedCount === 1;
  }

  async function refreshSkillDeletionClaim(
    skillId: string | Types.ObjectId,
    owner: string,
    leaseMs: number,
  ): Promise<boolean> {
    const result = await deletionModel().updateOne(
      { skillId, claimOwner: owner, claimExpiresAt: { $gt: new Date() } },
      { $set: { claimExpiresAt: new Date(Date.now() + leaseMs) } },
    );
    return result.matchedCount === 1;
  }

  async function releaseSkillDeletionClaim(
    skillId: string | Types.ObjectId,
    owner: string,
  ): Promise<void> {
    await deletionModel().updateOne(
      { skillId, claimOwner: owner },
      { $unset: { claimOwner: '', claimExpiresAt: '' } },
    );
  }

  async function completeSkillDeletion(
    skillId: string | Types.ObjectId,
    owner: string,
  ): Promise<boolean> {
    const result = await deletionModel().updateOne(
      { skillId, claimOwner: owner, claimExpiresAt: { $gt: new Date() } },
      { $set: { completedAt: new Date() } },
    );
    return result.matchedCount === 1;
  }

  async function reopenSkillDeletion(skillId: string | Types.ObjectId): Promise<void> {
    await deletionModel().updateOne({ skillId }, { $unset: { completedAt: '', nextCheckAt: '' } });
  }

  async function scheduleSkillDeletionRecheck(
    skillId: string | Types.ObjectId,
    owner: string,
    delayMs: number,
  ): Promise<boolean> {
    const now = new Date();
    const result = await deletionModel().updateOne(
      { skillId, claimOwner: owner, claimExpiresAt: { $gt: now }, completedAt: { $exists: true } },
      { $set: { nextCheckAt: new Date(now.getTime() + delayMs) } },
    );
    return result.modifiedCount === 1;
  }

  async function reserveSkillUploadIntent(input: IntentInput): Promise<ISkillUploadIntent> {
    // Publish the future blob reference before checking the parent. Deletion
    // marks the parent first, then scans intents: it must either see this row
    // or make the check below fail before any bytes are written.
    try {
      const intent = (await intentModel().create({ ...input, state: 'uploading' })).toObject();
      const skill = await skillModel()
        .findOne({ _id: input.skillId, deletingAt: { $exists: false } })
        .select('_id')
        .lean();
      if (!skill) {
        throw Object.assign(new Error('Skill is being deleted'), { code: 'SKILL_DELETING' });
      }
      return intent;
    } catch (error) {
      await intentModel().updateOne(
        { fileId: input.fileId, writerId: input.writerId, state: 'uploading' },
        { $set: { state: 'abandoned' } },
      );
      throw error;
    }
  }

  async function transitionSkillUploadIntent(
    fileId: string,
    writerId: string,
    from: ISkillUploadIntent['state'],
    to: ISkillUploadIntent['state'],
    recoverFiles?: boolean,
  ): Promise<boolean> {
    if (recoverFiles && from === 'committing' && to === 'committed') {
      const intent = await intentModel()
        .findOne({ fileId, writerId, state: from })
        .read('primary')
        .select('skillId')
        .lean();
      if (intent) await publishSkillFiles(mongoose, intent.skillId);
    }
    const result = await intentModel().updateOne(
      { fileId, writerId, state: from },
      { $set: { state: to } },
    );
    if (result.modifiedCount === 1) return true;
    return Boolean(await intentModel().exists({ fileId, writerId, state: to }));
  }

  async function listSkillUploadIntents(
    skillId: string | Types.ObjectId,
    options: { cleanupOnly?: boolean } = {},
  ): Promise<ISkillUploadIntent[]> {
    return (await intentModel()
      .find({
        skillId,
        ...(options.cleanupOnly ? pendingCleanupFilter : {}),
      })
      .lean()) as ISkillUploadIntent[];
  }

  async function getSkillUploadIntent(fileId: string): Promise<ISkillUploadIntent | null> {
    return (await intentModel().findOne({ fileId }).lean()) as ISkillUploadIntent | null;
  }

  async function* iterateSkillCleanupFiles(
    skillId: string,
    batchSize: number,
  ): AsyncGenerator<ISkillFile[]> {
    const cursor = skillFileModel()
      .find({ skillId })
      .select('-content')
      .lean()
      .cursor({ batchSize });
    yield* cleanupCursorBatches<ISkillFile>(cursor, batchSize);
  }

  async function* iterateSkillCleanupIntents(
    skillId: string,
    batchSize: number,
  ): AsyncGenerator<ISkillUploadIntent[]> {
    const cursor = intentModel()
      .find({
        skillId,
        ...pendingCleanupFilter,
      })
      .lean()
      .cursor({ batchSize });
    yield* cleanupCursorBatches<ISkillUploadIntent>(cursor, batchSize);
  }

  async function hasInFlightSkillUploads(skillId: string): Promise<boolean> {
    return Boolean(
      await intentModel().exists({ skillId, state: { $in: ['uploading', 'committing'] } }),
    );
  }

  async function listExistingSkillFileIds(skillId: string, fileIds: string[]): Promise<string[]> {
    if (fileIds.length === 0) return [];
    const rows = await skillFileModel()
      .find({ skillId, file_id: { $in: fileIds } })
      .select('file_id')
      .lean();
    return rows.map((row) => row.file_id);
  }

  /** Operator-only recovery: call only after independently confirming the writer has stopped. */
  async function recoverStoppedSkillUploadIntent(
    fileId: string,
    expectedWriterId: string,
  ): Promise<StoppedSkillUploadRecovery> {
    const intent = await getSkillUploadIntent(fileId);
    if (!intent) return { status: 'missing' };
    if (
      intent.writerId !== expectedWriterId ||
      (intent.state !== 'uploading' && intent.state !== 'committing')
    ) {
      return { status: 'changed' };
    }
    const rowExists = await skillFileExistsForIntent(intent.skillId.toString(), fileId);
    if (rowExists) await publishSkillFiles(mongoose, intent.skillId);
    const state = rowExists ? 'committed' : 'abandoned';
    const result = await intentModel().updateOne(
      { fileId, writerId: expectedWriterId, state: intent.state },
      { $set: { state } },
    );
    return result.modifiedCount === 1 ? { status: 'recovered', state } : { status: 'changed' };
  }

  async function finishSkillUploadCleanupHold(
    fileId: string,
    owner: string,
    cleanup: boolean,
  ): Promise<boolean> {
    const result = await intentModel().updateOne(
      { fileId, state: 'committed', cleanupHoldOwner: owner },
      cleanup
        ? {
            $set: { cleanupRequestedAt: new Date() },
            $unset: { cleanupHoldOwner: '', nextCheckAt: '' },
          }
        : { $unset: { cleanupHoldOwner: '', cleanupRequestedAt: '' } },
    );
    return result.matchedCount === 1;
  }

  /** Operator-only recovery after confirming the replacement writer has stopped. */
  async function recoverStoppedSkillUploadCleanupHold(
    fileId: string,
    expectedOwner: string,
  ): Promise<StoppedSkillUploadCleanupHoldRecovery> {
    const intent = await getSkillUploadIntent(fileId);
    if (!intent) return { status: 'missing' };
    if (intent.state !== 'committed' || intent.cleanupHoldOwner !== expectedOwner) {
      return { status: 'changed' };
    }
    const rowExists = await skillFileExistsForIntent(intent.skillId.toString(), fileId);
    const cleanup = !rowExists;
    const released = await finishSkillUploadCleanupHold(fileId, expectedOwner, cleanup);
    return released ? { status: 'recovered', cleanup } : { status: 'changed' };
  }

  async function listAbandonedSkillUploadIntents(limit = 100): Promise<ISkillUploadIntent[]> {
    const now = new Date();
    return (await intentModel()
      .find({
        cleanupHoldOwner: { $exists: false },
        $or: [
          { state: 'abandoned' },
          {
            state: 'committed',
            cleanupRequestedAt: { $exists: true },
            cleanedAt: { $exists: false },
          },
        ],
        $and: [
          { $or: [{ claimExpiresAt: { $exists: false } }, { claimExpiresAt: { $lte: now } }] },
          { $or: [{ nextCheckAt: { $exists: false } }, { nextCheckAt: { $lte: now } }] },
        ],
      })
      .sort({ lastCleanupAttemptAt: 1, createdAt: 1 })
      .limit(limit)
      .lean()) as ISkillUploadIntent[];
  }

  async function claimAbandonedSkillUploadIntent(
    fileId: string,
    owner: string,
    leaseMs: number,
  ): Promise<boolean> {
    const now = new Date();
    const result = await intentModel().updateOne(
      {
        fileId,
        cleanupHoldOwner: { $exists: false },
        $or: [
          { state: 'abandoned' },
          {
            state: 'committed',
            cleanupRequestedAt: { $exists: true },
            cleanedAt: { $exists: false },
          },
        ],
        $and: [
          {
            $or: [
              { claimExpiresAt: { $exists: false } },
              { claimExpiresAt: { $lte: now } },
              { claimOwner: owner },
            ],
          },
          { $or: [{ nextCheckAt: { $exists: false } }, { nextCheckAt: { $lte: now } }] },
        ],
      },
      { $set: { claimOwner: owner, claimExpiresAt: new Date(now.getTime() + leaseMs) } },
    );
    return result.matchedCount === 1;
  }

  async function refreshAbandonedSkillUploadIntentClaim(
    fileId: string,
    owner: string,
    leaseMs: number,
  ): Promise<boolean> {
    // Finishing cleanup changes eligibility for a new claim, not ownership of this lease.
    const result = await intentModel().updateOne(
      {
        fileId,
        cleanupHoldOwner: { $exists: false },
        claimOwner: owner,
        claimExpiresAt: { $gt: new Date() },
        $or: [
          { state: 'abandoned' },
          {
            state: 'committed',
            cleanupRequestedAt: { $exists: true },
          },
        ],
      },
      { $set: { claimExpiresAt: new Date(Date.now() + leaseMs) } },
    );
    return result.matchedCount === 1;
  }

  async function noteAbandonedSkillUploadIntentAttempt(fileId: string): Promise<void> {
    await intentModel().updateOne({ fileId }, { $set: { lastCleanupAttemptAt: new Date() } });
  }

  async function releaseAbandonedSkillUploadIntentClaim(
    fileId: string,
    owner: string,
  ): Promise<void> {
    await intentModel().updateOne(
      { fileId, claimOwner: owner },
      { $unset: { claimOwner: '', claimExpiresAt: '' } },
    );
  }

  /** Legacy keys lack a tenant segment. Check the scoped parent and the durable
   * source of the key, then look for conflicting references across all tenants. */
  async function ownsLegacySkillBlob(blob: LegacyBlob): Promise<boolean> {
    const { skillId, fileId, tenantId, author, storageKey, kind } = blob;
    const identity = { skillId, tenantId, author, source: 's3' };
    const [parent, record, conflict, file] = await Promise.all([
      skillModel().exists({ _id: skillId, tenantId }).read('primary'),
      kind === 'intent'
        ? intentModel()
            .exists({
              ...identity,
              fileId,
              storageKey,
              writerId: 'legacy-replacement',
              state: 'committed',
              cleanedAt: { $exists: false },
              cleanupHoldOwner: { $exists: false },
            })
            .read('primary')
        : skillFileModel()
            .exists({
              ...identity,
              file_id: fileId,
              $or: [{ storageKey }, { storageKey: null, filepath: storageKey }],
            })
            .read('primary'),
      runAsSystem(async () =>
        skillFileModel()
          .exists({
            file_id: fileId,
            ...(kind === 'file' ? { skillId: { $ne: skillId } } : {}),
          })
          .read('primary'),
      ),
      runAsSystem(async () => mongoose.models.File.exists({ file_id: fileId }).read('primary')),
    ]);
    return Boolean(parent && record && !conflict && !file);
  }

  /** Withdraw a permanently unsafe request without claiming the blob was deleted. */
  async function stopSkillUploadCleanup(fileId: string, owner: string): Promise<boolean> {
    const result = await intentModel().updateOne(
      {
        fileId,
        state: 'committed',
        claimOwner: owner,
        claimExpiresAt: { $gt: new Date() },
        cleanupHoldOwner: { $exists: false },
        cleanedAt: { $exists: false },
        cleanupRequestedAt: { $exists: true },
      },
      {
        $set: { lastCleanupAttemptAt: new Date() },
        $unset: { cleanupRequestedAt: '', claimOwner: '', claimExpiresAt: '' },
      },
    );
    return result.matchedCount === 1;
  }

  async function skillFileExistsForIntent(skillId: string, fileId: string): Promise<boolean> {
    return Boolean(await skillFileModel().exists({ skillId, file_id: fileId }));
  }

  async function markSkillUploadIntentCleaned(fileId: string): Promise<void> {
    await intentModel().updateOne({ fileId }, { $set: { cleanedAt: new Date() } });
  }

  /** A committed upload rolled back before publication must remain sweepable. */
  async function queueCommittedSkillUploadCleanup(fileId: string): Promise<void> {
    const result = await intentModel().updateOne(
      { fileId, state: 'committed', cleanedAt: { $exists: false } },
      { $set: { state: 'abandoned' }, $unset: { nextCheckAt: '' } },
    );
    if (result.matchedCount === 1) return;
    const intent = await intentModel().findOne({ fileId }).lean();
    if (intent?.state !== 'abandoned' && !intent?.cleanedAt) {
      throw new Error(`Skill blob cleanup intent is missing or invalid: ${fileId}`);
    }
  }

  /**
   * Account clean-up for an author's finished uploads. A record goes when its file is gone or a
   * live file row names the blob. A blob with no row is handed to the sweeper, which keeps the
   * record until it has removed the blob. Uploads still in flight, held or claimed are left to
   * the writer or sweeper that owns them.
   */
  async function deleteUserSkillUploadIntents(userId: string): Promise<void> {
    const settled = {
      author: userId,
      state: 'committed' as const,
      cleanupHoldOwner: { $exists: false },
      $or: [{ claimExpiresAt: { $exists: false } }, { claimExpiresAt: { $lte: new Date() } }],
    };
    await intentModel().deleteMany({ ...settled, cleanedAt: { $exists: true } });

    /** A replacement queues the old blob on its record before it changes the file row. */
    const unqueued = {
      ...settled,
      cleanedAt: { $exists: false },
      cleanupRequestedAt: { $exists: false },
    };
    const cursor = intentModel()
      .find(unqueued)
      .select('skillId fileId')
      .lean()
      .cursor({ batchSize: 100 });
    for await (const intents of cleanupCursorBatches<ISkillUploadIntent>(cursor, 100)) {
      const rows = await skillFileModel()
        .find({ file_id: { $in: intents.map((intent) => intent.fileId) } })
        .select('skillId file_id')
        .lean();
      const named = new Set(rows.map((row) => `${row.skillId}:${row.file_id}`));
      const live: string[] = [];
      const lone: string[] = [];
      for (const { skillId, fileId } of intents) {
        (named.has(`${skillId}:${fileId}`) ? live : lone).push(fileId);
      }
      await intentModel().deleteMany({ ...unqueued, fileId: { $in: live } });
      await intentModel().updateMany(
        { ...unqueued, fileId: { $in: lone } },
        { $set: { state: 'abandoned' }, $unset: { nextCheckAt: '' } },
      );
    }
  }

  async function scheduleAbandonedSkillUploadIntentRecheck(
    fileId: string,
    owner: string,
    delayMs: number,
  ): Promise<boolean> {
    const now = new Date();
    const result = await intentModel().updateOne(
      {
        fileId,
        cleanupHoldOwner: { $exists: false },
        claimOwner: owner,
        claimExpiresAt: { $gt: now },
        $or: [
          { state: 'abandoned' },
          {
            state: 'committed',
            cleanupRequestedAt: { $exists: true },
          },
        ],
      },
      { $set: { nextCheckAt: new Date(now.getTime() + delayMs) } },
    );
    return result.modifiedCount === 1;
  }

  return {
    beginSkillDeletion,
    getSkillDeletion,
    discoverUnjournaledDeletions,
    listPendingSkillDeletions,
    listSkillDeletionTombstones,
    noteSkillDeletionAttempt,
    claimSkillDeletion,
    refreshSkillDeletionClaim,
    releaseSkillDeletionClaim,
    completeSkillDeletion,
    reopenSkillDeletion,
    scheduleSkillDeletionRecheck,
    reserveSkillUploadIntent,
    transitionSkillUploadIntent,
    listSkillUploadIntents,
    iterateSkillCleanupFiles,
    iterateSkillCleanupIntents,
    hasInFlightSkillUploads,
    listExistingSkillFileIds,
    getSkillUploadIntent,
    recoverStoppedSkillUploadIntent,
    finishSkillUploadCleanupHold,
    recoverStoppedSkillUploadCleanupHold,
    listAbandonedSkillUploadIntents,
    deleteUserSkillUploadIntents,
    claimAbandonedSkillUploadIntent,
    refreshAbandonedSkillUploadIntentClaim,
    noteAbandonedSkillUploadIntentAttempt,
    releaseAbandonedSkillUploadIntentClaim,
    ownsLegacySkillBlob,
    stopSkillUploadCleanup,
    skillFileExistsForIntent,
    markSkillUploadIntentCleaned,
    queueCommittedSkillUploadCleanup,
    scheduleAbandonedSkillUploadIntentRecheck,
  };
}

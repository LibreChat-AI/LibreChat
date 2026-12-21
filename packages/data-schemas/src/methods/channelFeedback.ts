import type { ChannelReplyMapping, ChannelFeedbackActor } from 'librechat-data-provider';
import type {
  ChannelReplyRecord,
  ChannelFeedbackLedger,
  ChannelFeedbackEventRecord,
} from '~/models/channelFeedback';
import type { ChannelFeedbackReplySource } from './channelFeedbackSource';
import type { ChannelFeedbackSourceState } from './channelFeedbackScope';
import {
  readStoredFeedback,
  readChannelFeedbackAuthority,
  sameFeedbackSource,
  ChannelFeedbackAuthorityError,
} from './channelFeedbackScope';
import { acknowledgeFeedbackReceipt } from './channelFeedbackCheckpoint';
import { readChannelFeedbackReplySource } from './channelFeedbackSource';
import { createChannelIndexGate } from './channelIndexes';
import { assertChannelTenant } from './channelScope';
export type { ChannelFeedbackLedger, ChannelFeedbackEventRecord } from '~/models/channelFeedback';
export type { ChannelFeedbackReplySource } from './channelFeedbackSource';
export { ChannelFeedbackAuthorityError } from './channelFeedbackScope';

/** Two ratings, each with five supported skin tones plus the default emoji, per delivery part. */
export {
  CHANNEL_FEEDBACK_VOTE_SLOTS_HARD_MAX,
  CHANNEL_FEEDBACK_RECEIPT_RETENTION_MS,
  channelFeedbackReactionIdentity,
  isLaterChannelFeedbackEvent,
} from './channelFeedbackProtocol';

/** The writes that storing a row needs, the same for all three kinds of rows. */
interface FeedbackRows {
  updateOne(
    filter: object,
    update: object,
    options: object,
  ): PromiseLike<{ upsertedCount: number }>;
  deleteOne(filter: object): PromiseLike<unknown>;
}

/** What one piece of work may rely on, and the rows it has stored and not yet checked again. */
interface ActiveAuthority {
  mapping: ChannelReplyMapping;
  state: ChannelFeedbackSourceState;
  stored: Array<{
    erase: () => Promise<unknown>;
    keep: (expiredAt: Date | null) => Promise<unknown>;
  }>;
}

export interface ChannelFeedbackStorage {
  deferChannelFeedbackEvent(record: ChannelFeedbackEventRecord, retryAtMs: number): Promise<void>;
  deferChannelFeedbackExport(
    record: ChannelFeedbackLedger,
    now: number,
    retryAtMs: number,
  ): Promise<void>;
  withAuthority<T>(
    mapping: ChannelReplyMapping,
    work: (storage: ChannelFeedbackStorage) => Promise<T>,
  ): Promise<T>;
  isAuthorityCurrent(mapping: ChannelReplyMapping): Promise<boolean>;
  /** Ineligible sources return null; database/operational failures throw. */
  readChannelReplyTrace(mapping: ChannelReplyMapping): Promise<ChannelFeedbackSourceState | null>;
  readReplySource(
    actor: ChannelFeedbackActor,
    externalMessageKey: string,
  ): Promise<ChannelFeedbackReplySource | null>;
  putChannelReply(mapping: ChannelReplyMapping): Promise<ChannelReplyMapping>;
  getChannelReply(
    actor: ChannelFeedbackActor,
    externalMessageKey: string,
  ): Promise<ChannelReplyMapping | null>;
  admitChannelFeedbackEvent(
    record: ChannelFeedbackEventRecord,
  ): Promise<ChannelFeedbackEventRecord>;
  pendingChannelFeedbackEvents(
    tenantId: string,
    limit: number,
    now?: number,
  ): Promise<ChannelFeedbackEventRecord[]>;
  markChannelFeedbackEvent(record: ChannelFeedbackEventRecord): Promise<void>;
  ensureChannelFeedback(record: ChannelFeedbackLedger): Promise<ChannelFeedbackLedger>;
  getChannelFeedback(tenantId: string, key: string): Promise<ChannelFeedbackLedger | null>;
  saveChannelFeedback(record: ChannelFeedbackLedger, expectedRevision: number): Promise<boolean>;
  claimChannelFeedbackExport(
    candidate: ChannelFeedbackLedger,
    leaseId: string,
    now: number,
    leaseUntilMs: number,
  ): Promise<ChannelFeedbackLedger | null>;
  finishChannelFeedbackExport(
    record: ChannelFeedbackLedger,
    leaseId: string,
    success: boolean,
    retryAtMs: number,
    finishedAt: number,
  ): Promise<void>;
  pendingChannelFeedbackExports(
    tenantId: string,
    now: number,
    limit: number,
  ): Promise<ChannelFeedbackLedger[]>;
}

export function createChannelFeedbackStorage(
  mongoose: typeof import('mongoose'),
): ChannelFeedbackStorage {
  const replies = () => mongoose.model<ChannelReplyRecord>('ChannelReply');
  const events = () => mongoose.model<ChannelFeedbackEventRecord>('ChannelFeedbackEvent');
  const ledger = () => mongoose.model<ChannelFeedbackLedger>('ChannelFeedback');
  const ensureIndexes = createChannelIndexGate(() => [replies(), events(), ledger()]);
  function page(tenantId: string, limit: number) {
    assertChannelTenant(tenantId);
    // Same structural maximum as the existing feedback worker batch schema.
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
      throw new TypeError('Invalid feedback metadata page');
  }
  function createStorage(active?: ActiveAuthority): ChannelFeedbackStorage {
    /** Checks before the work, and again after it if the work stored a row. */
    async function guard<T>(
      mapping: ChannelReplyMapping,
      work: (authority: ActiveAuthority) => Promise<T>,
    ): Promise<T> {
      await ensureIndexes();
      if (active) {
        if (!sameFeedbackSource(active.mapping, mapping)) throw new ChannelFeedbackAuthorityError();
        return work(active);
      }
      const state = await readChannelFeedbackAuthority(mongoose, mapping);
      const authority: ActiveAuthority = { mapping, state, stored: [] };
      try {
        return await work(authority);
      } finally {
        if (authority.stored.length) await settle(authority);
      }
    }
    /** Keeps the rows that were just stored, unless what they belong to was deleted before. */
    async function settle({ mapping, stored }: ActiveAuthority): Promise<void> {
      try {
        const { expiredAt } = await readChannelFeedbackAuthority(mongoose, mapping);
        await Promise.all(stored.map((row) => row.keep(expiredAt)));
      } catch (error) {
        if (!(error instanceof ChannelFeedbackAuthorityError)) throw error;
        // A channel that is only paused deletes nothing, and the vote may have been counted.
        const state = await readStoredFeedback(mongoose, mapping);
        await Promise.all(stored.map((row) => (state ? row.keep(state.expiredAt) : row.erase())));
        throw error;
      }
    }
    /** Stores the row unless it is there already. */
    async function admit(
      { state, stored }: ActiveAuthority,
      rows: FeedbackRows,
      filter: Record<string, string>,
      record: ChannelReplyRecord | ChannelFeedbackEventRecord | ChannelFeedbackLedger,
    ): Promise<void> {
      const { expiredAt: _expiredAt, ...insert } = record;
      const write = () =>
        rows.updateOne(
          filter,
          {
            $setOnInsert: { ...insert, unchecked: true },
            ...(state.expiredAt && { $min: { expiredAt: state.expiredAt } }),
          },
          { upsert: true },
        );
      const own = { ...filter, unchecked: true };
      const row = {
        erase: async () => rows.deleteOne(own),
        keep: async (expiredAt: Date | null) =>
          rows.updateOne(
            own,
            { $unset: { unchecked: 1 }, ...(expiredAt && { $min: { expiredAt } }) },
            { timestamps: false },
          ),
      };
      try {
        if ((await write()).upsertedCount) stored.push(row);
      } catch (error) {
        // Somebody else has just stored it.
        if (!(error instanceof mongoose.mongo.MongoServerError) || error.code !== 11000)
          throw error;
        if ((await write()).upsertedCount) stored.push(row);
      }
    }
    /** A row is only gone right after it was stored when a deletion found it. */
    function present<T>(row: T | null): T {
      if (!row) throw new ChannelFeedbackAuthorityError();
      return row;
    }
    const storage: ChannelFeedbackStorage = {
      async deferChannelFeedbackEvent(record, retryAtMs) {
        assertChannelTenant(record.tenantId);
        if (!Number.isSafeInteger(retryAtMs) || retryAtMs < 0)
          throw new TypeError('Invalid feedback retry deadline');
        await events().updateOne(
          {
            tenantId: record.tenantId,
            channelId: record.channelId,
            eventId: record.eventId,
            digest: record.digest,
            processed: false,
          },
          { $max: { retryAtMs } },
        );
      },
      async deferChannelFeedbackExport(record, now, retryAtMs) {
        assertChannelTenant(record.tenantId);
        if (!Number.isSafeInteger(now) || !Number.isSafeInteger(retryAtMs) || retryAtMs < now)
          throw new TypeError('Invalid feedback retry deadline');
        await ledger().updateOne(
          {
            tenantId: record.tenantId,
            key: record.key,
            revision: record.revision,
            exportStatus: 'pending',
            $or: [{ leaseUntilMs: { $exists: false } }, { leaseUntilMs: { $lte: now } }],
          },
          { $max: { retryAtMs } },
        );
      },
      async withAuthority<T>(
        mapping: ChannelReplyMapping,
        work: (storage: ChannelFeedbackStorage) => Promise<T>,
      ): Promise<T> {
        return guard(mapping, (authority) => work(createStorage(authority)));
      },
      async readChannelReplyTrace(mapping) {
        try {
          return await guard(mapping, async ({ state }) => state);
        } catch (error) {
          if (error instanceof ChannelFeedbackAuthorityError) return null;
          throw error;
        }
      },
      async isAuthorityCurrent(mapping) {
        try {
          await guard(mapping, async () => undefined);
          return true;
        } catch (error) {
          if (error instanceof ChannelFeedbackAuthorityError) return false;
          throw error;
        }
      },
      readReplySource: (actor, key) => readChannelFeedbackReplySource(mongoose, actor, key),
      async putChannelReply(mapping) {
        const { tenantId, channelId, teamId, externalMessageKey } = mapping;
        const filter = { tenantId, channelId, teamId, externalMessageKey };
        return guard(mapping, async (authority) => {
          await admit(authority, replies(), filter, mapping);
          return present(await replies().findOne(filter).read('primary').lean());
        });
      },
      async getChannelReply(actor, externalMessageKey) {
        assertChannelTenant(actor.tenantId);
        return replies()
          .findOne({
            tenantId: actor.tenantId,
            channelId: actor.channelId,
            teamId: actor.teamId,
            channelRevision: actor.channelRevision,
            agentId: actor.agentId,
            externalMessageKey,
          })
          .read('primary')
          .lean();
      },
      async admitChannelFeedbackEvent(record) {
        const { tenantId, channelId, eventId } = record;
        const filter = { tenantId, channelId, eventId };
        return guard(record.mapping, async (authority) => {
          await admit(authority, events(), filter, record);
          return present(await events().findOne(filter).read('primary').lean());
        });
      },
      async pendingChannelFeedbackEvents(tenantId, limit, now = Date.now()) {
        page(tenantId, limit);
        // Rotation must remain fair even when the retry delay expires between scans.
        return events()
          .find({
            tenantId,
            processed: false,
            $and: [
              { $or: [{ retryAtMs: { $exists: false } }, { retryAtMs: { $lte: now } }] },
              { $or: [{ expiredAt: null }, { expiredAt: { $gt: new Date() } }] },
            ],
          })
          .sort({ updatedAt: 1, _id: 1 })
          .limit(limit)
          .read('primary')
          .lean();
      },
      async markChannelFeedbackEvent(record) {
        await guard(record.mapping, () => acknowledgeFeedbackReceipt(mongoose, record));
      },
      async ensureChannelFeedback(record) {
        const { tenantId, key } = record;
        const filter = { tenantId, key };
        const entry = { ...record, scoreTimestamp: record.scoreTimestamp ?? new Date() };
        return guard(record.mapping, async (authority) => {
          await admit(authority, ledger(), filter, entry);
          return present(await ledger().findOne(filter).read('primary').lean());
        });
      },
      async getChannelFeedback(tenantId, key) {
        assertChannelTenant(tenantId);
        return ledger().findOne({ tenantId, key }).read('primary').lean();
      },
      async saveChannelFeedback(record, expectedRevision) {
        return guard(record.mapping, async () => {
          // The votes name their events, so a repeated event changes nothing the second time.
          const saved = await ledger().updateOne(
            { tenantId: record.tenantId, key: record.key, revision: expectedRevision },
            {
              $set: {
                votes: record.votes,
                rating: record.rating,
                revision: record.revision,
                exportStatus: 'pending',
                retryAtMs: 0,
              },
            },
          );
          return saved.matchedCount === 1;
        });
      },
      async claimChannelFeedbackExport(candidate, leaseId, now, leaseUntilMs) {
        if (
          !leaseId ||
          !Number.isSafeInteger(now) ||
          !Number.isSafeInteger(leaseUntilMs) ||
          leaseUntilMs <= now
        )
          throw new TypeError('Invalid feedback lease');
        return guard(candidate.mapping, async () => {
          if (!candidate.scoreTimestamp || !Number.isFinite(candidate.scoreTimestamp.getTime()))
            throw new TypeError('Invalid feedback score timestamp');
          return ledger()
            .findOneAndUpdate(
              {
                tenantId: candidate.tenantId,
                key: candidate.key,
                revision: candidate.revision,
                exportStatus: 'pending',
                retryAtMs: { $lte: now },
                $or: [{ leaseUntilMs: { $exists: false } }, { leaseUntilMs: { $lte: now } }],
              },
              { $set: { leaseId, leaseUntilMs } },
              { returnDocument: 'after' },
            )
            .lean();
        });
      },
      async finishChannelFeedbackExport(record, leaseId, success, retryAtMs, finishedAt) {
        await guard(record.mapping, async () => {
          const valid = success && record.leaseUntilMs != null && record.leaseUntilMs > finishedAt;
          const finished = await ledger().updateOne(
            {
              tenantId: record.tenantId,
              key: record.key,
              revision: record.revision,
              leaseId,
              leaseUntilMs: record.leaseUntilMs,
            },
            {
              $set: { exportStatus: valid ? 'sent' : 'pending', retryAtMs },
              $unset: { leaseId: '', leaseUntilMs: '' },
            },
          );
          if (!finished.matchedCount)
            await ledger().updateOne(
              {
                tenantId: record.tenantId,
                key: record.key,
                leaseId,
                leaseUntilMs: record.leaseUntilMs,
              },
              { $unset: { leaseId: '', leaseUntilMs: '' } },
            );
        });
      },
      async pendingChannelFeedbackExports(tenantId, now, limit) {
        page(tenantId, limit);
        return ledger()
          .find({
            tenantId,
            exportStatus: 'pending',
            retryAtMs: { $lte: now },
            $or: [{ leaseUntilMs: { $exists: false } }, { leaseUntilMs: { $lte: now } }],
          })
          .sort({ updatedAt: 1 })
          .limit(limit)
          .read('primary')
          .lean();
      },
    };
    return storage;
  }
  return createStorage();
}

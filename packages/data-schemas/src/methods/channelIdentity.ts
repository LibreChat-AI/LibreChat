import type { ChannelExternalIdentity } from 'librechat-data-provider';
import type { ClientSession } from 'mongoose';
import type { ChannelIdentityRecord } from '~/models/channelIdentity';
import {
  assertChannelTenant,
  initializeChannelScope,
  touchChannelAuthority,
  lockChannelScope,
} from './channelScope';
import { startRequiredTransactionSession } from '~/utils/transactions';
import { createSlackWorkspaceModel } from '~/models/slackWorkspace';
import { prepareChannelOwnerAdmission } from './channelOwner';
import { createChannelIndexGate } from './channelIndexes';
import { slackIdentityFilter } from './channelProvider';
export type { ChannelIdentityRecord } from '~/models/channelIdentity';

export interface ChannelIdentityStorage {
  readChannelIdentity(identity: ChannelExternalIdentity): Promise<ChannelIdentityRecord | null>;
  readChannelTicket(tenantId: string, ticketHash: string): Promise<ChannelIdentityRecord | null>;
  readChannelLink(tenantId: string, linkId: string): Promise<ChannelIdentityRecord | null>;
  listChannelLinks(tenantId: string, userId: string): Promise<ChannelIdentityRecord[]>;
  /**
   * Keyset page by `_id`; `next` is the last returned row's id when more rows follow.
   * With `activeAt`, only rows active and unexpired at that time are paged.
   */
  pageChannelLinks(
    tenantId: string,
    userId: string,
    after: string | undefined,
    limit: number,
    activeAt?: number,
  ): Promise<{ records: ChannelIdentityRecord[]; next: string | null }>;
  /** Counts over every owned row at `now`: all rows, unexpired active and unexpired accepted. */
  countChannelLinks(
    tenantId: string,
    userId: string,
    now: number,
  ): Promise<{ total: number; active: number; attention: number }>;
  /** Slack team names for the given team ids, read in one query. */
  readSlackTeamNames(tenantId: string, teamIds: string[]): Promise<Map<string, string>>;
  /** Attach only to the exact live ticket; no upserts or identity-state changes. */
  saveChannelIdentityReply(
    record: ChannelIdentityRecord,
    reply: NonNullable<ChannelIdentityRecord['slackReply']>,
  ): Promise<boolean>;
  claimChannelIdentityReply(
    record: ChannelIdentityRecord,
    reply: NonNullable<ChannelIdentityRecord['slackReply']>,
  ): Promise<boolean>;
  clearChannelIdentityReply(tenantId: string, linkId: string, attempt: string): Promise<void>;
  /** Full private replacement; every state joins the open channel fence and exact identity CAS. */
  saveChannelIdentity(
    record: ChannelIdentityRecord,
    expectedRevision: string | null,
  ): Promise<boolean>;
  /** Owner-only authority reduction remains available after the channel closes. */
  revokeChannelIdentity(
    owner: Pick<ChannelIdentityRecord, 'tenantId' | 'linkId' | 'revision'> & { userId: string },
    revision: string,
  ): Promise<boolean>;
  /**
   * Owner-only revocation of exact (link, revision) pairs, one transaction per channel; answers
   * how many rows it revoked. A row whose revision moved since it was read is left alone.
   */
  revokeChannelLinks(
    owner: { tenantId: string; userId: string },
    rows: ReadonlyArray<{ linkId: string; revision: string; channelId: string }>,
    revision: string,
  ): Promise<number>;
  /** Existing-row authority reduction only: no inserts or private-field replacements. */
  revokeChannelIdentities(tenantId: string, channelId: string, revision: string): Promise<void>;
}

export function createChannelIdentityStorage(
  mongoose: typeof import('mongoose'),
): ChannelIdentityStorage {
  const model = () => mongoose.model<ChannelIdentityRecord>('ChannelIdentity');
  const ensureIndexes = createChannelIndexGate(() => [model()]);
  return {
    async readChannelIdentity(identity) {
      assertChannelTenant(identity.tenantId);
      return model()
        .findOne({
          ...slackIdentityFilter,
          tenantId: identity.tenantId,
          'identity.channelId': identity.channelId,
          'identity.teamId': identity.teamId,
          'identity.externalUserId': identity.externalUserId,
        })
        .select('+ticketHash +slackReply')
        .lean();
    },
    async readChannelTicket(tenantId, ticketHash) {
      assertChannelTenant(tenantId);
      return model()
        .findOne({ tenantId, ticketHash, ...slackIdentityFilter })
        .select('+ticketHash +slackReply')
        .lean();
    },
    async readChannelLink(tenantId, linkId) {
      assertChannelTenant(tenantId);
      return model()
        .findOne({ tenantId, linkId, ...slackIdentityFilter })
        .select('+ticketHash +slackReply')
        .lean();
    },
    async listChannelLinks(tenantId, userId) {
      assertChannelTenant(tenantId);
      return model()
        .find({ tenantId, userId, ...slackIdentityFilter })
        .sort({ createdAt: -1 })
        .lean();
    },
    async pageChannelLinks(tenantId, userId, after, limit, activeAt) {
      assertChannelTenant(tenantId);
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000)
        throw new TypeError('Invalid channel link page size');
      if (after !== undefined && !/^[a-f0-9]{24}$/.test(after))
        throw new TypeError('Invalid channel link cursor');
      const found = await model()
        .find({
          tenantId,
          userId,
          ...slackIdentityFilter,
          ...(after && { _id: { $gt: new mongoose.Types.ObjectId(after) } }),
          ...(activeAt !== undefined && { state: 'active', expiresAtMs: { $gt: activeAt } }),
        })
        .sort({ _id: 1 })
        .limit(limit + 1)
        .lean();
      const page = found.slice(0, limit);
      return {
        records: page.map(({ _id, ...record }) => record),
        next: found.length > limit ? String(page[page.length - 1]._id) : null,
      };
    },
    async countChannelLinks(tenantId, userId, now) {
      assertChannelTenant(tenantId);
      const owner = { tenantId, userId, ...slackIdentityFilter };
      const [total, active, attention] = await Promise.all([
        model().countDocuments(owner),
        model().countDocuments({ ...owner, state: 'active', expiresAtMs: { $gt: now } }),
        model().countDocuments({ ...owner, state: 'accepted', ticketExpiresAtMs: { $gt: now } }),
      ]);
      return { total, active, attention };
    },
    async readSlackTeamNames(tenantId, teamIds) {
      assertChannelTenant(tenantId);
      if (!teamIds.length) return new Map();
      const rows = await createSlackWorkspaceModel(mongoose)
        .find({
          tenantId: tenantId === '_' ? null : tenantId,
          teamId: { $in: [...new Set(teamIds)] },
          status: 'active',
          removedAt: { $exists: false },
        })
        .select('teamId teamName')
        .lean();
      return new Map(rows.map((row) => [row.teamId, row.teamName]));
    },
    async saveChannelIdentityReply(record, reply) {
      assertChannelTenant(record.tenantId);
      if (reply.attempt !== record.ticketHash) throw new TypeError('Reply ticket mismatch');
      // Existing-row only: deletion cannot be followed by a callback upsert.
      const result = await model().updateOne(
        {
          ...slackIdentityFilter,
          tenantId: record.tenantId,
          linkId: record.linkId,
          ticketHash: reply.attempt,
          state: { $in: ['pending', 'accepted'] },
          identity: record.identity,
          slackReply: { $exists: false },
        },
        { $set: { slackReply: reply } },
        { runValidators: true },
      );
      return result.matchedCount === 1;
    },
    async claimChannelIdentityReply(record, reply) {
      assertChannelTenant(record.tenantId);
      const result = await model().updateOne(
        {
          ...slackIdentityFilter,
          tenantId: record.tenantId,
          linkId: record.linkId,
          revision: record.revision,
          state: 'accepted',
          ticketHash: reply.attempt,
          'slackReply.encryptedUrl': reply.encryptedUrl,
          'slackReply.attempt': reply.attempt,
          'slackReply.claimed': { $ne: true },
        },
        { $set: { 'slackReply.claimed': true } },
      );
      return result.modifiedCount === 1;
    },
    async clearChannelIdentityReply(tenantId, linkId, attempt) {
      assertChannelTenant(tenantId);
      await model().updateOne(
        { tenantId, linkId, ...slackIdentityFilter, 'slackReply.attempt': attempt },
        { $unset: { slackReply: '' } },
      );
    },
    async saveChannelIdentity(record, expectedRevision) {
      assertChannelTenant(record.tenantId);
      if (
        record.identity.provider !== undefined ||
        record.identity.applicationId !== undefined ||
        record.identity.guildId !== undefined
      )
        return false;
      if (record.tenantId !== record.identity.tenantId)
        throw new TypeError('Channel identity tenant mismatch');
      if (typeof record.identity.channelRevision !== 'string' || !record.identity.channelRevision)
        throw new TypeError('Channel revision required');
      await ensureIndexes();
      if (
        (!record.userId && record.accountLabel != null) ||
        (['accepted', 'active'].includes(record.state) && !record.userId)
      )
        throw new TypeError('Channel account identity required');
      // This API replaces a complete private record; omitted optional fields are cleared.
      const fields: Omit<ChannelIdentityRecord, 'tenantId' | 'linkId'> = {
        identity: record.identity,
        revision: record.revision,
        state: record.state,
        ticketHash: record.ticketHash,
        ticketExpiresAtMs: record.ticketExpiresAtMs,
        expiresAtMs: record.expiresAtMs,
        ...(record.userId ? { userId: record.userId } : {}),
        ...(record.accountLabel != null ? { accountLabel: record.accountLabel } : {}),
      };
      const absent = {
        ...(['pending', 'revoked'].includes(record.state) ? { slackReply: '' } : {}),
        ...(!record.userId ? { userId: '' } : {}),
        ...(record.accountLabel == null ? { accountLabel: '' } : {}),
      };
      const persist = async (session: ClientSession): Promise<boolean> => {
        if (expectedRevision === null) {
          await model().create([{ tenantId: record.tenantId, linkId: record.linkId, ...fields }], {
            session,
          });
          return true;
        }
        const result = await model().updateOne(
          {
            tenantId: record.tenantId,
            linkId: record.linkId,
            revision: expectedRevision,
            ...slackIdentityFilter,
            'identity.tenantId': record.identity.tenantId,
            'identity.channelId': record.identity.channelId,
            'identity.teamId': record.identity.teamId,
            'identity.externalUserId': record.identity.externalUserId,
            'identity.agentId': record.identity.agentId,
          },
          { $set: fields, ...(Object.keys(absent).length ? { $unset: absent } : {}) },
          { session, runValidators: true },
        );
        return result.modifiedCount === 1;
      };
      try {
        // Every full save can create/replace private data, including revoked records.
        await initializeChannelScope(mongoose, record.tenantId, record.identity.channelId);
        const admit = record.userId
          ? await prepareChannelOwnerAdmission(mongoose, {
              userId: record.userId,
              tenantId: record.tenantId === '_' ? undefined : record.tenantId,
            })
          : undefined;
        const session = await startRequiredTransactionSession(mongoose);
        try {
          let saved = false;
          await session.withTransaction(async () => {
            if (admit && !(await admit(session))) {
              saved = false;
              return;
            }
            if (
              !(await touchChannelAuthority(
                mongoose,
                {
                  tenantId: record.tenantId,
                  channelId: record.identity.channelId,
                  agentId: record.identity.agentId,
                  channelRevision: record.identity.channelRevision,
                  teamId: record.identity.teamId,
                },
                session,
              ))
            ) {
              saved = false;
              return;
            }
            saved = await persist(session);
          });
          return saved;
        } finally {
          await session.endSession();
        }
      } catch (error) {
        if (error instanceof mongoose.mongo.MongoServerError && error.code === 11000) return false;
        throw error;
      }
    },

    async revokeChannelIdentity(owner, revision) {
      assertChannelTenant(owner.tenantId);
      if (
        ![owner.tenantId, owner.userId, owner.linkId, owner.revision, revision].every(
          (value) => typeof value === 'string' && value.length > 0,
        )
      )
        throw new TypeError('Channel identity revocation requires owner and revision');
      const filter = {
        ...slackIdentityFilter,
        tenantId: owner.tenantId,
        userId: owner.userId,
        linkId: owner.linkId,
        revision: owner.revision,
      };
      const record = await model().findOne(filter).select('identity.channelId').lean();
      if (!record) return false;
      await initializeChannelScope(mongoose, owner.tenantId, record.identity.channelId);
      const session = await startRequiredTransactionSession(mongoose);
      try {
        let matched = false;
        await session.withTransaction(async () => {
          await lockChannelScope(mongoose, owner.tenantId, record.identity.channelId, session);
          const result = await model().updateOne(
            filter,
            { $set: { state: 'revoked', revision }, $unset: { slackReply: '' } },
            { session, runValidators: true },
          );
          matched = result.matchedCount === 1;
        });
        return matched;
      } finally {
        await session.endSession();
      }
    },

    async revokeChannelLinks(owner, rows, revision) {
      assertChannelTenant(owner.tenantId);
      if (
        ![owner.tenantId, owner.userId, revision].every(
          (value) => typeof value === 'string' && value.length > 0,
        )
      )
        throw new TypeError('Channel link revocation requires owner and revision');
      const channels = new Map<string, Array<{ linkId: string; revision: string }>>();
      for (const row of rows) {
        const pairs = channels.get(row.channelId) ?? [];
        pairs.push({ linkId: row.linkId, revision: row.revision });
        channels.set(row.channelId, pairs);
      }
      let revoked = 0;
      for (const [channelId, pairs] of channels) {
        await initializeChannelScope(mongoose, owner.tenantId, channelId);
        const session = await startRequiredTransactionSession(mongoose);
        try {
          let count = 0;
          await session.withTransaction(async () => {
            await lockChannelScope(mongoose, owner.tenantId, channelId, session);
            const result = await model().updateMany(
              {
                ...slackIdentityFilter,
                tenantId: owner.tenantId,
                userId: owner.userId,
                'identity.channelId': channelId,
                $or: pairs,
              },
              { $set: { state: 'revoked', revision }, $unset: { slackReply: '' } },
              { session, runValidators: true },
            );
            count = result.modifiedCount;
          });
          revoked += count;
        } finally {
          await session.endSession();
        }
      }
      return revoked;
    },

    async revokeChannelIdentities(tenantId, channelId, revision) {
      assertChannelTenant(tenantId);
      await initializeChannelScope(mongoose, tenantId, channelId);
      const session = await startRequiredTransactionSession(mongoose);
      try {
        await session.withTransaction(async () => {
          await lockChannelScope(mongoose, tenantId, channelId, session);
          await model().updateMany(
            { tenantId, 'identity.channelId': channelId, state: { $ne: 'revoked' } },
            { $set: { state: 'revoked', revision }, $unset: { slackReply: '' } },
            { session, runValidators: true },
          );
        });
      } finally {
        await session.endSession();
      }
    },
  };
}

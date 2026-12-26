import { sanitizeSlackActorHandle, workspaceIdentityChannelId } from 'librechat-data-provider';
import type { ChannelExternalIdentity } from 'librechat-data-provider';
import type { ChannelIdentityPendingPrompt, ChannelIdentityRecord } from '~/models/channelIdentity';
import {
  assertChannelTenant,
  hasChannelAuthority,
  isChannelScopeClosed,
  MAX_WORKSPACE_IDENTITY_ROWS,
  validLegacyOrigins,
} from './channelScope';
import { assertChannelOwner, isChannelOwnerClosed } from './channelOwner';
import { createSlackWorkspaceModel } from '~/models/slackWorkspace';
import { createAgentChannelModel } from '~/models/channel';
import { createChannelIndexGate } from './channelIndexes';
import { slackIdentityFilter } from './channelProvider';
export type { ChannelIdentityPendingPrompt, ChannelIdentityRecord } from '~/models/channelIdentity';

export type WorkspaceIdentityLookup =
  | { kind: 'workspace'; record: ChannelIdentityRecord; hasLegacyConflict?: boolean }
  | { kind: 'legacy'; record: ChannelIdentityRecord }
  | { kind: 'conflict' }
  | { kind: 'none' };

export interface ChannelIdentityStorage {
  readChannelIdentity(identity: ChannelExternalIdentity): Promise<ChannelIdentityRecord | null>;
  /**
   * Resolves the workspace-scoped Slack identity for `(tenantId, teamId, appId, externalUserId)`.
   * Falls back to live legacy per-channel rows for the same Slack app on unmigrated databases
   * (preferring `preferredChannelId` when valid so existing run bindings stay intact) and fails
   * closed (`kind: 'conflict'`) if multiple distinct LibreChat `userId`s hold active links.
   */
  readWorkspaceIdentity(
    tenantId: string,
    teamId: string,
    appId: string,
    externalUserId: string,
    now: number,
    preferredChannelId?: string,
  ): Promise<WorkspaceIdentityLookup>;
  /** Whether at least one active Slack channel exists in `(tenantId, teamId, appId)` for this user. */
  hasActiveSlackTeamChannel(
    tenantId: string,
    teamId: string,
    appId: string,
    userId?: string,
  ): Promise<boolean>;
  /** Resolves the Slack app ID for an active shared workspace installation. */
  readSlackWorkspaceAppId(
    tenantId: string,
    workspaceId: string,
    teamId: string,
  ): Promise<string | null>;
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
  /** Monotonic, non-resurrecting sliding expiration update without bumping `revision`. */
  touchChannelIdentityExpiry(input: {
    tenantId: string;
    linkId: string;
    revision: string;
    userId: string;
    now: number;
    nextExpiresAtMs: number;
  }): Promise<boolean>;
  /** Opportunistic handle backfill without changing `revision` or authority state. */
  updateChannelIdentityHandle(input: {
    tenantId: string;
    linkId: string;
    revision: string;
    actorHandle: string;
  }): Promise<boolean>;
  /** Atomically claims an unexpired held first prompt once for an active link revision. */
  claimChannelPendingPrompt(input: {
    tenantId: string;
    linkId: string;
    revision: string;
    userId: string;
    attempt: string;
    now: number;
  }): Promise<ChannelIdentityPendingPrompt | null>;
  /** Clears any held first prompt and its metadata after replay, expiry, or rejection. */
  clearChannelPendingPrompt(
    tenantId: string,
    linkId: string,
    attempt?: string,
    outcome?: { replayed: boolean; attachments?: boolean },
  ): Promise<void>;
  /** Removes superseded legacy per-channel rows for the same Slack app after a workspace link is confirmed. */
  retireLegacyChannelIdentitiesForWorkspaceActor(
    tenantId: string,
    teamId: string,
    appId: string,
    externalUserId: string,
    keepLinkId: string,
  ): Promise<number>;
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
    async readWorkspaceIdentity(tenantId, teamId, appId, externalUserId, now, preferredChannelId) {
      assertChannelTenant(tenantId);
      if (!appId) return { kind: 'none' };
      await ensureIndexes();
      const rows = await model()
        .find({
          ...slackIdentityFilter,
          tenantId,
          'identity.teamId': teamId,
          'identity.externalUserId': externalUserId,
          $or: [
            { scope: 'workspace', 'identity.appId': appId },
            {
              scope: { $ne: 'workspace' },
              'identity.appId': { $in: [null, appId] },
              userId: { $exists: true, $nin: [null, ''] },
              $or: [
                { state: 'active', expiresAtMs: { $gt: now } },
                { state: 'accepted', ticketExpiresAtMs: { $gt: now } },
              ],
            },
          ],
        })
        .select('+ticketHash +slackReply')
        .limit(MAX_WORKSPACE_IDENTITY_ROWS + 1)
        .read('primary')
        .lean();
      if (rows.length > MAX_WORKSPACE_IDENTITY_ROWS) return { kind: 'conflict' };
      if (!rows.length) return { kind: 'none' };

      const workspaceRow = rows.find(
        (row) => row.scope === 'workspace' && row.identity.appId === appId,
      );
      const activeLegacy = rows.filter(
        (row) =>
          row.scope !== 'workspace' &&
          row.state === 'active' &&
          row.expiresAtMs > now &&
          row.userId,
      );
      const activeValidity = await validLegacyOrigins(mongoose, tenantId, activeLegacy, appId);
      const validActiveLegacy = activeLegacy.filter((_, index) => activeValidity[index]);

      const activeUserIds = new Set<string>();
      if (
        workspaceRow &&
        workspaceRow.state === 'active' &&
        workspaceRow.expiresAtMs > now &&
        workspaceRow.userId
      ) {
        activeUserIds.add(workspaceRow.userId);
      }
      for (const row of validActiveLegacy) {
        if (row.userId) activeUserIds.add(row.userId);
      }

      if (workspaceRow) {
        const hasLegacyConflict =
          activeUserIds.size > 1 ||
          (workspaceRow.state === 'active' &&
            workspaceRow.userId != null &&
            validActiveLegacy.some((row) => row.userId !== workspaceRow.userId));
        return hasLegacyConflict
          ? { kind: 'workspace', record: workspaceRow, hasLegacyConflict: true }
          : { kind: 'workspace', record: workspaceRow };
      }

      if (activeUserIds.size > 1) return { kind: 'conflict' };

      if (validActiveLegacy.length > 0) {
        if (preferredChannelId) {
          const preferred = validActiveLegacy.find(
            (row) => row.identity.channelId === preferredChannelId,
          );
          if (preferred) return { kind: 'legacy', record: preferred };
        }
        validActiveLegacy.sort(
          (a, b) => b.expiresAtMs - a.expiresAtMs || a.linkId.localeCompare(b.linkId),
        );
        return { kind: 'legacy', record: validActiveLegacy[0] };
      }

      const acceptedLegacy = rows.filter(
        (row) =>
          row.scope !== 'workspace' &&
          row.state === 'accepted' &&
          row.ticketExpiresAtMs > now &&
          row.userId,
      );
      if (acceptedLegacy.length > 0) {
        const validity = await validLegacyOrigins(mongoose, tenantId, acceptedLegacy, appId);
        const valid = acceptedLegacy.filter((_, index) => validity[index]);
        if (!valid.length) return { kind: 'none' };
        const acceptedUserIds = new Set(valid.map((row) => row.userId));
        if (acceptedUserIds.size > 1) return { kind: 'conflict' };
        if (preferredChannelId) {
          const preferred = valid.find((row) => row.identity.channelId === preferredChannelId);
          if (preferred) return { kind: 'legacy', record: preferred };
        }
        valid.sort(
          (a, b) => b.ticketExpiresAtMs - a.ticketExpiresAtMs || a.linkId.localeCompare(b.linkId),
        );
        return { kind: 'legacy', record: valid[0] };
      }

      return { kind: 'none' };
    },
    async hasActiveSlackTeamChannel(tenantId, teamId, appId, userId) {
      assertChannelTenant(tenantId);
      if (!appId) return false;
      const partition = !tenantId || tenantId === '_' ? { $in: [null, ''] } : tenantId;
      const channels = createAgentChannelModel(mongoose);
      const workspaces = await createSlackWorkspaceModel(mongoose)
        .find({
          tenantId: tenantId === '_' ? null : tenantId,
          teamId,
          appId,
          status: 'active',
        })
        .select('workspaceId')
        .read('primary')
        .lean();
      if (workspaces.length > 0) {
        const hasWorkspaceChannel = await channels
          .exists({
            tenantId: partition,
            type: 'slack',
            status: 'active',
            credentialMode: 'per_user',
            workspaceId: { $in: workspaces.map((ws) => ws.workspaceId) },
          })
          .read('primary');
        if (hasWorkspaceChannel) return true;
      }
      const modeFilter: Array<
        { credentialMode: 'per_user' } | { credentialMode: 'shared'; createdBy: string }
      > = userId
        ? [{ credentialMode: 'per_user' }, { credentialMode: 'shared', createdBy: userId }]
        : [{ credentialMode: 'per_user' }];
      const hasStandalone = await channels
        .exists({
          tenantId: partition,
          type: 'slack',
          status: 'active',
          workspaceId: { $exists: false },
          'slack.teamId': teamId,
          'slack.appId': appId,
          $or: modeFilter,
        })
        .read('primary');
      return Boolean(hasStandalone);
    },
    async readSlackWorkspaceAppId(tenantId, workspaceId, teamId) {
      assertChannelTenant(tenantId);
      const row = await createSlackWorkspaceModel(mongoose)
        .findOne({
          tenantId: tenantId === '_' ? null : tenantId,
          workspaceId,
          teamId,
          status: 'active',
          removedAt: { $exists: false },
        })
        .select('appId')
        .read('primary')
        .lean();
      return row?.appId ?? null;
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
    async touchChannelIdentityExpiry(input) {
      assertChannelTenant(input.tenantId);
      if (
        !Number.isSafeInteger(input.now) ||
        !Number.isSafeInteger(input.nextExpiresAtMs) ||
        input.nextExpiresAtMs <= input.now
      )
        return false;
      const result = await model().updateOne(
        {
          ...slackIdentityFilter,
          tenantId: input.tenantId,
          linkId: input.linkId,
          revision: input.revision,
          userId: input.userId,
          state: 'active',
          expiresAtMs: { $gt: input.now, $lt: input.nextExpiresAtMs },
        },
        {
          $set: {
            expiresAtMs: input.nextExpiresAtMs,
            lastUsedAtMs: input.now,
          },
        },
      );
      return result.modifiedCount === 1;
    },
    async updateChannelIdentityHandle(input) {
      assertChannelTenant(input.tenantId);
      const handle = sanitizeSlackActorHandle(input.actorHandle);
      if (!handle) return false;
      const result = await model().updateOne(
        {
          ...slackIdentityFilter,
          tenantId: input.tenantId,
          linkId: input.linkId,
          revision: input.revision,
          state: { $in: ['pending', 'accepted', 'active'] },
        },
        { $set: { actorHandle: handle } },
      );
      return result.modifiedCount === 1;
    },
    async claimChannelPendingPrompt(input) {
      assertChannelTenant(input.tenantId);
      const updated = await model()
        .findOneAndUpdate(
          {
            ...slackIdentityFilter,
            tenantId: input.tenantId,
            linkId: input.linkId,
            revision: input.revision,
            userId: input.userId,
            state: 'active',
            ticketHash: input.attempt,
            'pendingPrompt.attempt': input.attempt,
            'pendingPrompt.expiresAtMs': { $gt: input.now },
            'pendingPrompt.replayedAtMs': { $exists: false },
          },
          {
            $set: { 'pendingPrompt.replayedAtMs': input.now },
            $unset: { pendingPromptMeta: '' },
          },
          { returnDocument: 'after' },
        )
        .select('+pendingPrompt')
        .lean();
      return updated?.pendingPrompt ?? null;
    },
    async clearChannelPendingPrompt(tenantId, linkId, attempt, outcome) {
      assertChannelTenant(tenantId);
      const replayOutcome =
        outcome?.replayed && attempt
          ? { attempt, ...(outcome.attachments ? { attachments: true as const } : {}) }
          : undefined;
      await model().updateOne(
        {
          tenantId,
          linkId,
          ...slackIdentityFilter,
          ...(attempt ? { 'pendingPrompt.attempt': attempt } : {}),
        },
        {
          $unset: { pendingPrompt: '', pendingPromptMeta: '' },
          ...(replayOutcome ? { $set: { replayOutcome } } : {}),
        },
      );
    },
    async retireLegacyChannelIdentitiesForWorkspaceActor(
      tenantId,
      teamId,
      appId,
      externalUserId,
      keepLinkId,
    ) {
      assertChannelTenant(tenantId);
      if (!appId) return 0;
      const legacyRows = await model()
        .find({
          ...slackIdentityFilter,
          tenantId,
          'identity.teamId': teamId,
          'identity.externalUserId': externalUserId,
          scope: { $ne: 'workspace' },
          linkId: { $ne: keepLinkId },
        })
        .select('linkId identity')
        .read('primary')
        .lean();
      if (!legacyRows.length) return 0;
      const channelIds = [...new Set(legacyRows.map((row) => row.identity.channelId))];
      const partition = !tenantId || tenantId === '_' ? { $in: [null, ''] } : tenantId;
      const [channels, workspaces] = await Promise.all([
        createAgentChannelModel(mongoose)
          .find({ tenantId: partition, type: 'slack', channelId: { $in: channelIds } })
          .select('channelId workspaceId slack.teamId slack.appId')
          .read('primary')
          .lean(),
        createSlackWorkspaceModel(mongoose)
          .find({
            tenantId: tenantId === '_' ? null : tenantId,
            teamId,
            appId,
          })
          .select('workspaceId')
          .read('primary')
          .lean(),
      ]);
      const matchingWorkspaceIds = new Set(workspaces.map((ws) => ws.workspaceId));
      const matchingChannelIds = new Set(
        channels
          .filter((ch) =>
            ch.workspaceId
              ? matchingWorkspaceIds.has(ch.workspaceId)
              : ch.slack?.teamId === teamId && ch.slack?.appId === appId,
          )
          .map((ch) => ch.channelId),
      );
      const matchingLinkIds = legacyRows
        .filter((row) => matchingChannelIds.has(row.identity.channelId))
        .map((row) => row.linkId);
      if (!matchingLinkIds.length) return 0;
      const result = await model().deleteMany({
        ...slackIdentityFilter,
        tenantId,
        linkId: { $in: matchingLinkIds },
        scope: { $ne: 'workspace' },
      });
      return result.deletedCount;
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
      const isWorkspace = record.scope === 'workspace';
      if (isWorkspace) {
        if (typeof record.originChannelId !== 'string' || !record.originChannelId)
          throw new TypeError('Workspace channel identity requires originChannelId');
        if (typeof record.identity.appId !== 'string' || !record.identity.appId)
          throw new TypeError('Workspace channel identity requires appId');
        if (
          record.identity.channelId !==
          workspaceIdentityChannelId(record.identity.teamId, record.identity.appId)
        )
          throw new TypeError('Workspace channel identity requires workspace channel anchor');
      }
      await ensureIndexes();
      if (
        (!record.userId && record.accountLabel != null) ||
        (['accepted', 'active'].includes(record.state) && !record.userId)
      )
        throw new TypeError('Channel account identity required');
      if (record.pendingPrompt) {
        if (
          record.pendingPrompt.attempt !== record.ticketHash ||
          record.pendingPrompt.actor.teamId !== record.identity.teamId ||
          (record.identity.appId && record.pendingPrompt.actor.appId !== record.identity.appId) ||
          record.pendingPrompt.actor.externalUserId !== record.identity.externalUserId ||
          record.pendingPrompt.expiresAtMs > record.ticketExpiresAtMs
        ) {
          throw new TypeError('Pending prompt does not match identity ticket');
        }
      }
      const actorHandle =
        record.actorHandle != null ? sanitizeSlackActorHandle(record.actorHandle) : undefined;
      const clearPendingPrompt =
        record.state === 'revoked' || (record.state === 'pending' && !record.pendingPrompt);
      const pendingPromptMeta = record.pendingPrompt
        ? {
            attempt: record.pendingPrompt.attempt,
            expiresAtMs: record.pendingPrompt.expiresAtMs,
          }
        : record.pendingPromptMeta;
      // This API replaces a complete private record; omitted optional fields are cleared.
      const fields: Omit<ChannelIdentityRecord, 'tenantId' | 'linkId'> = {
        identity: record.identity,
        revision: record.revision,
        revisedAt: new Date(),
        ...(isWorkspace ? { scope: 'workspace' as const } : {}),
        ...(record.originChannelId ? { originChannelId: record.originChannelId } : {}),
        ...(record.originAppVerified === true ? { originAppVerified: true } : {}),
        ...(record.originExternalChannelId
          ? { originExternalChannelId: record.originExternalChannelId }
          : {}),
        state: record.state,
        ticketHash: record.ticketHash,
        ticketExpiresAtMs: record.ticketExpiresAtMs,
        expiresAtMs: record.expiresAtMs,
        ...(record.lastUsedAtMs != null ? { lastUsedAtMs: record.lastUsedAtMs } : {}),
        ...(record.userId ? { userId: record.userId } : {}),
        ...(record.accountLabel != null ? { accountLabel: record.accountLabel } : {}),
        ...(actorHandle != null ? { actorHandle } : {}),
        ...(!clearPendingPrompt && record.pendingPrompt
          ? { pendingPrompt: record.pendingPrompt }
          : {}),
        ...(!clearPendingPrompt && pendingPromptMeta ? { pendingPromptMeta } : {}),
      };
      const absent = {
        ...(['pending', 'revoked'].includes(record.state)
          ? { slackReply: '', replayOutcome: '' }
          : {}),
        ...(clearPendingPrompt ? { pendingPrompt: '', pendingPromptMeta: '' } : {}),
        ...(!isWorkspace ? { scope: '' } : {}),
        ...(!record.originChannelId ? { originChannelId: '' } : {}),
        ...(record.originAppVerified !== true ? { originAppVerified: '' } : {}),
        ...(!record.originExternalChannelId ? { originExternalChannelId: '' } : {}),
        ...(record.lastUsedAtMs == null ? { lastUsedAtMs: '' } : {}),
        ...(!record.userId ? { userId: '' } : {}),
        ...(record.accountLabel == null ? { accountLabel: '' } : {}),
        ...(actorHandle == null ? { actorHandle: '' } : {}),
      };
      const { tenantId, linkId, userId, revision } = record;
      const { channelId, agentId, channelRevision, teamId } = record.identity;
      const authChannelId = isWorkspace ? record.originChannelId! : channelId;
      const account = userId
        ? { userId, tenantId: tenantId === '_' ? undefined : tenantId }
        : undefined;
      if (account) assertChannelOwner(account);
      /** Both deletions close their scope before they look for rows. */
      const isDeleted = async (): Promise<boolean> => {
        const closed = await Promise.all([
          isChannelScopeClosed(mongoose, tenantId, authChannelId),
          account ? isChannelOwnerClosed(mongoose, account) : false,
        ]);
        return closed.some(Boolean);
      };
      const persist = async (): Promise<boolean> => {
        if (expectedRevision === null) {
          await model().create({ tenantId, linkId, ...fields, unchecked: true });
          return true;
        }
        const filter = isWorkspace
          ? {
              tenantId,
              linkId,
              revision: expectedRevision,
              scope: 'workspace' as const,
              ...slackIdentityFilter,
              'identity.tenantId': record.identity.tenantId,
              'identity.channelId': channelId,
              'identity.teamId': teamId,
              'identity.appId': record.identity.appId,
              'identity.externalUserId': record.identity.externalUserId,
            }
          : {
              tenantId,
              linkId,
              revision: expectedRevision,
              scope: { $exists: false },
              ...slackIdentityFilter,
              'identity.tenantId': record.identity.tenantId,
              'identity.channelId': channelId,
              'identity.teamId': teamId,
              'identity.externalUserId': record.identity.externalUserId,
              'identity.agentId': agentId,
            };
        const result = await model().updateOne(
          filter,
          {
            $set: { ...fields, unchecked: true },
            ...(Object.keys(absent).length ? { $unset: absent } : {}),
          },
          { runValidators: true },
        );
        return result.modifiedCount === 1;
      };
      const authority = {
        tenantId,
        channelId: authChannelId,
        agentId,
        channelRevision,
        teamId,
        ...(record.identity.appId ? { appId: record.identity.appId } : {}),
      };
      const [deleted, authorized] = await Promise.all([
        isDeleted(),
        hasChannelAuthority(mongoose, authority),
      ]);
      if (deleted || !authorized) return false;
      try {
        if (!(await persist())) return false;
      } catch (error) {
        if (error instanceof mongoose.mongo.MongoServerError && error.code === 11000) return false;
        throw error;
      }
      // A channel that is only paused keeps the link: every use asks for its authority again.
      const own = { tenantId, linkId, revision };
      if (await isDeleted()) {
        await model().deleteOne(own);
        return false;
      }
      await model().updateOne(own, { $unset: { unchecked: 1 } });
      return true;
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
      const result = await model().updateOne(
        filter,
        {
          $set: { state: 'revoked', revision },
          $unset: { slackReply: '', pendingPrompt: '', pendingPromptMeta: '', replayOutcome: '' },
        },
        { runValidators: true },
      );
      return result.matchedCount === 1;
    },

    async revokeChannelLinks(owner, rows, revision) {
      assertChannelTenant(owner.tenantId);
      if (
        ![owner.tenantId, owner.userId, revision].every(
          (value) => typeof value === 'string' && value.length > 0,
        )
      )
        throw new TypeError('Channel link revocation requires owner and revision');
      if (!rows.length) return 0;
      const result = await model().updateMany(
        {
          ...slackIdentityFilter,
          tenantId: owner.tenantId,
          userId: owner.userId,
          $or: rows.map((row) => ({
            linkId: row.linkId,
            revision: row.revision,
            'identity.channelId': row.channelId,
          })),
        },
        {
          $set: { state: 'revoked', revision },
          $unset: { slackReply: '', pendingPrompt: '', pendingPromptMeta: '', replayOutcome: '' },
        },
        { runValidators: true },
      );
      return result.modifiedCount;
    },

    async revokeChannelIdentities(tenantId, channelId, revision) {
      assertChannelTenant(tenantId);
      await model().updateMany(
        {
          tenantId,
          'identity.channelId': channelId,
          scope: { $ne: 'workspace' },
          state: { $ne: 'revoked' },
        },
        {
          $set: { state: 'revoked', revision },
          $unset: { slackReply: '', pendingPrompt: '', pendingPromptMeta: '', replayOutcome: '' },
        },
        { runValidators: true },
      );
    },
  };
}

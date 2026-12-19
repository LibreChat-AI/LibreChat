import { nanoid } from 'nanoid';
import { createHash } from 'node:crypto';
import { workspaceIdentityChannelId } from 'librechat-data-provider';
import type { Connection } from 'mongoose';
import type { ChannelIdentityRecord } from '~/models/channelIdentity';
import { SLACK_WORKSPACE_IDENTITY_INDEX } from '~/models/channelIdentity';
import { slackIdentityFilter } from '~/methods/channelProvider';
import { responseScopeKeys } from '~/methods/responseScope';
import { buildIndexWithRetry } from '~/utils/retry';

const NAMESPACE_NOT_FOUND = 26;

export interface SlackWorkspaceIdentityMigrationResult {
  workspaceIndex: boolean;
  groupsScanned: number;
  migrated: number;
  deduplicated: number;
  revokedConflicts: number;
  skippedInvalid: number;
  skippedActiveRuns: number;
  skippedPending: number;
  alreadyWorkspace: number;
}

const ACTIVE_RUN_STATES = ['queued', 'executing', 'requires_action', 'delivering'] as const;

type StoredIdentityRow = ChannelIdentityRecord & {
  _id: unknown;
  updatedAt?: Date;
};

interface StoredChannelRow {
  channelId: string;
  tenantId?: string | null;
  agentId: string;
  createdBy: string;
  type: string;
  status: string;
  credentialMode: string;
  revision?: string | null;
  workspaceId?: string;
  slack?: { teamId?: string; appId?: string };
}

async function listIndexes(
  connection: Connection,
  collectionName: string,
): Promise<Array<{
  name?: string;
  unique?: boolean;
  key: Record<string, unknown>;
  partialFilterExpression?: Record<string, unknown>;
}> | null> {
  try {
    return (await connection.db!.collection(collectionName).indexes()) as Array<{
      name?: string;
      unique?: boolean;
      key: Record<string, unknown>;
      partialFilterExpression?: Record<string, unknown>;
    }>;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === NAMESPACE_NOT_FOUND) {
      return null;
    }
    throw error;
  }
}

function isWorkspaceIdentityIndex(index: {
  unique?: boolean;
  key: Record<string, unknown>;
  partialFilterExpression?: Record<string, unknown>;
}): boolean {
  const keys = Object.keys(index.key);
  return (
    Boolean(index.unique) &&
    keys.length === 4 &&
    keys[0] === 'tenantId' &&
    index.key.tenantId === 1 &&
    keys[1] === 'identity.teamId' &&
    index.key['identity.teamId'] === 1 &&
    keys[2] === 'identity.appId' &&
    index.key['identity.appId'] === 1 &&
    keys[3] === 'identity.externalUserId' &&
    index.key['identity.externalUserId'] === 1 &&
    index.partialFilterExpression?.scope === 'workspace'
  );
}

function channelScopeKey(tenantId: string, channelId: string): string {
  return createHash('sha256')
    .update(JSON.stringify([tenantId || '_', channelId]))
    .digest('hex');
}

function isActiveUnexpired(row: StoredIdentityRow, now: number): boolean {
  return (
    row.state === 'active' &&
    typeof row.expiresAtMs === 'number' &&
    row.expiresAtMs > now &&
    typeof row.userId === 'string' &&
    row.userId.length > 0
  );
}

async function lookupRowAppId(
  connection: Connection,
  tenantId: string,
  row: StoredIdentityRow,
): Promise<string | null> {
  if (typeof row.identity?.appId === 'string' && row.identity.appId) {
    return row.identity.appId;
  }
  const channelId = row.identity?.channelId;
  if (!channelId) return null;
  const db = connection.db!;
  const partition = !tenantId || tenantId === '_' ? { $in: [null, ''] } : tenantId;
  const parent = await db
    .collection<StoredChannelRow>('agentchannels')
    .findOne(
      { tenantId: partition, channelId, type: 'slack' },
      { projection: { tenantId: 1, workspaceId: 1, slack: 1 } },
    );
  if (!parent) return null;
  if (parent.workspaceId) {
    const workspace = await db.collection<{ appId?: string }>('slackworkspaces').findOne(
      {
        workspaceId: parent.workspaceId,
        tenantId: !parent.tenantId || parent.tenantId === '_' ? null : parent.tenantId,
        teamId: row.identity.teamId,
      },
      { projection: { appId: 1 } },
    );
    return typeof workspace?.appId === 'string' && workspace.appId ? workspace.appId : null;
  }
  return typeof parent.slack?.appId === 'string' && parent.slack.appId ? parent.slack.appId : null;
}

async function resolveValidLegacyRowAppId(
  connection: Connection,
  tenantId: string,
  row: StoredIdentityRow,
): Promise<string | null> {
  const { channelId, channelRevision, agentId, teamId } = row.identity;
  if (!channelId || !channelRevision || !agentId || !teamId) return null;
  const db = connection.db!;
  const partition = !tenantId || tenantId === '_' ? { $in: [null, ''] } : tenantId;
  const [closedScope, parent, closedUser] = await Promise.all([
    db
      .collection('channelscopes')
      .findOne(
        { _id: channelScopeKey(tenantId, channelId) as unknown as never, closed: true },
        { projection: { _id: 1 } },
      ),
    db.collection<StoredChannelRow>('agentchannels').findOne(
      {
        tenantId: partition,
        channelId,
        type: 'slack',
        agentId,
        revision:
          channelRevision === channelId ? { $in: [null, channelRevision] } : channelRevision,
        status: { $in: ['active', 'disabled'] },
      },
      {
        projection: {
          channelId: 1,
          tenantId: 1,
          agentId: 1,
          createdBy: 1,
          type: 1,
          status: 1,
          credentialMode: 1,
          revision: 1,
          workspaceId: 1,
          slack: 1,
        },
      },
    ),
    row.userId
      ? db.collection('responsescopes').findOne(
          {
            _id: responseScopeKeys(
              { userId: row.userId, tenantId: tenantId === '_' ? undefined : tenantId },
              '',
            )[0] as unknown as never,
            closed: true,
          },
          { projection: { _id: 1 } },
        )
      : null,
  ]);
  if (closedScope || !parent || closedUser) return null;
  const closedCreator = await db.collection('responsescopes').findOne(
    {
      _id: responseScopeKeys(
        { userId: parent.createdBy, tenantId: parent.tenantId || undefined },
        '',
      )[0] as unknown as never,
      closed: true,
    },
    { projection: { _id: 1 } },
  );
  if (closedCreator) return null;
  if (parent.workspaceId) {
    if (parent.credentialMode !== 'per_user') return null;
    const workspace = await db.collection<{ appId?: string }>('slackworkspaces').findOne(
      {
        workspaceId: parent.workspaceId,
        tenantId: !parent.tenantId || parent.tenantId === '_' ? null : parent.tenantId,
        status: 'active',
        teamId,
      },
      { projection: { appId: 1 } },
    );
    return typeof workspace?.appId === 'string' && workspace.appId ? workspace.appId : null;
  }
  if (parent.slack?.teamId !== teamId) return null;
  if (parent.credentialMode === 'shared' && row.userId !== parent.createdBy) return null;
  return typeof parent.slack?.appId === 'string' && parent.slack.appId ? parent.slack.appId : null;
}

async function findActiveRunLinkIds(
  connection: Connection,
  tenantId: string,
  linkIds: string[],
): Promise<Set<string>> {
  if (!linkIds.length) return new Set();
  const rows = await connection
    .db!.collection<{ principal?: { linkId?: string } }>('channelruns')
    .find(
      {
        tenantId,
        'principal.linkId': { $in: linkIds },
        state: { $in: [...ACTIVE_RUN_STATES] },
      },
      { projection: { 'principal.linkId': 1 }, readPreference: 'primary' },
    )
    .toArray();
  const busy = new Set<string>();
  for (const row of rows) {
    if (typeof row.principal?.linkId === 'string' && row.principal.linkId) {
      busy.add(row.principal.linkId);
    }
  }
  return busy;
}

async function deleteUnbusyLegacyRows(
  connection: Connection,
  tenantId: string,
  rows: StoredIdentityRow[],
  result: SlackWorkspaceIdentityMigrationResult,
): Promise<void> {
  if (rows.length === 0) return;
  const busyLinks = await findActiveRunLinkIds(
    connection,
    tenantId,
    rows.map((row) => row.linkId),
  );
  if (busyLinks.size > 0) {
    result.skippedActiveRuns += 1;
  }
  const removable = rows.filter((row) => !busyLinks.has(row.linkId));
  if (removable.length === 0) return;
  const removed = await connection
    .db!.collection<StoredIdentityRow>('channelidentities')
    .deleteMany({
      $or: removable.map((row) => ({
        _id: row._id as never,
        revision: row.revision,
        state: row.state,
        scope: { $exists: false },
      })),
    });
  result.deduplicated += removed.deletedCount;
}

async function isOriginScopeStillOpen(
  connection: Connection,
  tenantId: string,
  originChannelId: string,
  userId: string | undefined,
): Promise<boolean> {
  const db = connection.db!;
  const [closedScope, closedUser] = await Promise.all([
    db
      .collection('channelscopes')
      .findOne(
        { _id: channelScopeKey(tenantId, originChannelId) as unknown as never, closed: true },
        { projection: { _id: 1 } },
      ),
    userId
      ? db.collection('responsescopes').findOne(
          {
            _id: responseScopeKeys(
              { userId, tenantId: tenantId === '_' ? undefined : tenantId },
              '',
            )[0] as unknown as never,
            closed: true,
          },
          { projection: { _id: 1 } },
        )
      : null,
  ]);
  return !closedScope && !closedUser;
}

/**
 * Safely migrates legacy per-channel Slack `ChannelIdentity` rows into workspace-scoped rows
 * keyed by `(tenantId, teamId, appId, externalUserId)`.
 *
 * Guarantees:
 * - Never touches Discord rows (strictly filters via `slackIdentityFilter`).
 * - Never merges across tenants, Slack teams, or separate Slack apps installed in the same team.
 * - Never resurrects links invalidated by channel deletion, mode change, workspace disconnect,
 *   or a revoked workspace link.
 * - Fails closed on conflicting active `userId`s for the same `(tenantId, teamId, appId, externalUserId)`:
 *   revokes all active/pending/accepted rows in the conflicting group and creates no active link.
 * - Preserves `linkId`, `revision`, and maximum `expiresAtMs` of the winning active row in place.
 * - Defers promotion or redundant-row deletion while a non-winning legacy `linkId` backs an active
 *   `ChannelRun`, re-checking on primary after workspace cutover before removing redundant rows.
 *   For zero disruption to runs mid-admission, run during a quiet window and re-run if
 *   `skippedActiveRuns > 0`; existing per-channel links keep working without running this cleanup.
 * - Idempotent and supports `dryRun`.
 */
export async function migrateSlackWorkspaceIdentities(
  connection: Connection,
  { dryRun = false, now = Date.now() }: { dryRun?: boolean; now?: number } = {},
): Promise<SlackWorkspaceIdentityMigrationResult> {
  const result: SlackWorkspaceIdentityMigrationResult = {
    workspaceIndex: false,
    groupsScanned: 0,
    migrated: 0,
    deduplicated: 0,
    revokedConflicts: 0,
    skippedInvalid: 0,
    skippedActiveRuns: 0,
    skippedPending: 0,
    alreadyWorkspace: 0,
  };

  const existingIndexes = await listIndexes(connection, 'channelidentities');
  const hasWorkspaceIndex = Boolean(existingIndexes?.some(isWorkspaceIdentityIndex));
  result.workspaceIndex = hasWorkspaceIndex;

  if (!existingIndexes) {
    return result;
  }

  const identities = connection.db!.collection<StoredIdentityRow>('channelidentities');

  if (!dryRun && !hasWorkspaceIndex) {
    await buildIndexWithRetry(
      () =>
        identities.createIndex(
          { tenantId: 1, 'identity.teamId': 1, 'identity.appId': 1, 'identity.externalUserId': 1 },
          {
            unique: true,
            name: SLACK_WORKSPACE_IDENTITY_INDEX,
            partialFilterExpression: { scope: 'workspace' },
          },
        ),
      `createIndex(channelidentities.${SLACK_WORKSPACE_IDENTITY_INDEX})`,
    );
    const verified = await listIndexes(connection, 'channelidentities');
    if (!verified?.some(isWorkspaceIdentityIndex)) {
      throw new Error('Slack workspace identity index could not be verified');
    }
    result.workspaceIndex = true;
  }

  const rows = await identities
    .find(slackIdentityFilter as Record<string, unknown>)
    .sort({ _id: 1 })
    .toArray();

  const groups = new Map<string, { appId: string; rows: StoredIdentityRow[] }>();
  for (const row of rows) {
    const tenantId = typeof row.tenantId === 'string' && row.tenantId ? row.tenantId : '';
    const teamId = typeof row.identity?.teamId === 'string' ? row.identity.teamId : '';
    const externalUserId =
      typeof row.identity?.externalUserId === 'string' ? row.identity.externalUserId : '';
    if (!tenantId || !teamId || !externalUserId || row.identity.tenantId !== tenantId) {
      result.skippedInvalid += 1;
      continue;
    }
    const appId = await lookupRowAppId(connection, tenantId, row);
    if (!appId) {
      result.skippedInvalid += 1;
      continue;
    }
    const groupKey = `${tenantId}\0${teamId}\0${appId}\0${externalUserId}`;
    const entry = groups.get(groupKey);
    if (entry) entry.rows.push(row);
    else groups.set(groupKey, { appId, rows: [row] });
  }

  result.groupsScanned = groups.size;

  for (const { appId, rows: group } of groups.values()) {
    const tenantId = group[0].tenantId;
    const teamId = group[0].identity.teamId;
    const workspaceRows = group.filter((row) => row.scope === 'workspace');
    const legacyRows = group.filter((row) => row.scope !== 'workspace');

    if (legacyRows.length === 0) {
      result.alreadyWorkspace += 1;
      continue;
    }

    const activeLegacy = legacyRows.filter((row) => isActiveUnexpired(row, now));
    const resolvedAppIds = await Promise.all(
      activeLegacy.map((row) => resolveValidLegacyRowAppId(connection, tenantId, row)),
    );
    const validActiveLegacy = activeLegacy.filter((_, index) => resolvedAppIds[index] === appId);
    const activeWorkspaceRows = workspaceRows.filter((row) => isActiveUnexpired(row, now));
    const distinctActiveUserIds = new Set<string>([
      ...activeWorkspaceRows.map((row) => row.userId!),
      ...validActiveLegacy.map((row) => row.userId!),
    ]);

    if (distinctActiveUserIds.size > 1) {
      const conflictRows = group.filter((row) =>
        ['active', 'accepted', 'pending'].includes(row.state),
      );
      if (dryRun) {
        result.revokedConflicts += 1;
        continue;
      }
      if (conflictRows.length > 0) {
        const revoked = await identities.updateMany(
          {
            $or: conflictRows.map((row) => ({
              _id: row._id as never,
              revision: row.revision,
              state: row.state,
            })),
          },
          {
            $set: { state: 'revoked', revision: nanoid() },
            $unset: {
              slackReply: '',
              pendingPrompt: '',
              pendingPromptMeta: '',
              replayOutcome: '',
            },
          },
        );
        if (revoked.modifiedCount > 0) result.revokedConflicts += 1;
      }
      continue;
    }

    if (distinctActiveUserIds.size === 0) {
      result.skippedInvalid += legacyRows.length;
      continue;
    }

    const hasLiveAcceptedLegacy = legacyRows.some(
      (row) => row.state === 'accepted' && row.ticketExpiresAtMs > now,
    );
    if (hasLiveAcceptedLegacy) {
      // Never delete or race an unexpired accepted legacy attempt awaiting Slack confirmation
      // (which may also hold a pending first prompt). Defer the group until it confirms or expires.
      result.skippedPending += 1;
      continue;
    }

    if (workspaceRows.length > 0) {
      const workspaceRow = workspaceRows[0];
      if (!isActiveUnexpired(workspaceRow, now)) {
        // Never resurrect a revoked, expired, or mid-relink workspace record from a legacy row.
        result.skippedInvalid += legacyRows.length;
        continue;
      }
      const agreeingLegacy = legacyRows.filter((row) => row.userId === workspaceRow.userId);
      const maxExpiresAtMs = Math.max(
        workspaceRow.expiresAtMs,
        ...validActiveLegacy.map((row) => row.expiresAtMs),
      );
      if (dryRun) {
        const busyLegacyLinks = await findActiveRunLinkIds(
          connection,
          tenantId,
          agreeingLegacy.map((row) => row.linkId),
        );
        result.deduplicated += agreeingLegacy.filter(
          (row) => !busyLegacyLinks.has(row.linkId),
        ).length;
        if (busyLegacyLinks.size > 0) result.skippedActiveRuns += 1;
        result.alreadyWorkspace += 1;
        continue;
      }
      const workspaceFilter = {
        _id: workspaceRow._id as never,
        revision: workspaceRow.revision,
        state: 'active' as const,
      };
      let workspaceStillCurrent = false;
      if (maxExpiresAtMs > workspaceRow.expiresAtMs) {
        const updated = await identities.updateOne(workspaceFilter, {
          $max: { expiresAtMs: maxExpiresAtMs },
        });
        workspaceStillCurrent = updated.matchedCount === 1;
      } else {
        workspaceStillCurrent =
          (await identities.findOne(workspaceFilter, { projection: { _id: 1 } })) != null;
      }
      if (workspaceStillCurrent) {
        await deleteUnbusyLegacyRows(connection, tenantId, agreeingLegacy, result);
      }
      result.alreadyWorkspace += 1;
      continue;
    }

    if (validActiveLegacy.length === 0) {
      result.skippedInvalid += legacyRows.length;
      continue;
    }

    validActiveLegacy.sort((a, b) => {
      if (b.expiresAtMs !== a.expiresAtMs) return b.expiresAtMs - a.expiresAtMs;
      const aUpdated = a.updatedAt ? new Date(a.updatedAt).getTime() : 0;
      const bUpdated = b.updatedAt ? new Date(b.updatedAt).getTime() : 0;
      if (bUpdated !== aUpdated) return bUpdated - aUpdated;
      return a.linkId.localeCompare(b.linkId);
    });

    const winner = validActiveLegacy[0];
    const maxExpiresAtMs = Math.max(...validActiveLegacy.map((row) => row.expiresAtMs));
    const bestHandle =
      winner.actorHandle ?? validActiveLegacy.find((row) => row.actorHandle)?.actorHandle;
    const bestLabel =
      winner.accountLabel ?? validActiveLegacy.find((row) => row.accountLabel)?.accountLabel;
    const redundantLegacy = legacyRows.filter(
      (row) => row._id !== winner._id && row.userId === winner.userId,
    );

    // Defer promotion if any non-winning legacy link still backs a live in-flight Slack run so
    // hasChannelRunAuthority() keeps matching the run's bound linkId until that run settles.
    const busyRedundantLinks = await findActiveRunLinkIds(
      connection,
      tenantId,
      redundantLegacy.map((row) => row.linkId),
    );
    if (busyRedundantLinks.size > 0) {
      result.skippedActiveRuns += 1;
      continue;
    }

    if (dryRun) {
      result.migrated += 1;
      result.deduplicated += redundantLegacy.length;
      continue;
    }

    const originChannelId = winner.identity.channelId;
    let promoted = false;
    try {
      const updated = await identities.updateOne(
        {
          _id: winner._id as never,
          revision: winner.revision,
          state: 'active',
          scope: { $exists: false },
        },
        {
          $set: {
            scope: 'workspace',
            originChannelId,
            'identity.appId': appId,
            'identity.channelId': workspaceIdentityChannelId(teamId, appId),
            ...(bestHandle ? { actorHandle: bestHandle } : {}),
            ...(bestLabel != null ? { accountLabel: bestLabel } : {}),
          },
          $max: { expiresAtMs: maxExpiresAtMs },
        },
      );
      promoted = updated.modifiedCount === 1;
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 11000)) {
        throw error;
      }
    }
    if (!promoted) continue;
    // Recheck the originating channel and user deletion fences after promotion so a concurrent
    // retireAgentChannel() or user deletion cannot leave an orphaned workspace-wide link behind.
    const stillValidAfterPromotion =
      (await isOriginScopeStillOpen(connection, tenantId, originChannelId, winner.userId)) &&
      (await resolveValidLegacyRowAppId(connection, tenantId, winner)) === appId;
    if (!stillValidAfterPromotion) {
      await identities.deleteOne({
        _id: winner._id as never,
        revision: winner.revision,
        scope: 'workspace',
      });
      result.skippedInvalid += 1;
      continue;
    }
    result.migrated += 1;
    // Re-check active runs on primary after the workspace row is live so any run admitted on a
    // redundant legacy link during promotion keeps its link row intact until it settles.
    await deleteUnbusyLegacyRows(connection, tenantId, redundantLegacy, result);
  }

  return result;
}

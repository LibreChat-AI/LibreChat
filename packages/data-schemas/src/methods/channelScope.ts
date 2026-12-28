import { createHash } from 'node:crypto';
import { isSlackAppVerified } from 'librechat-data-provider';
import type { ChannelIdentityRecord } from '~/models/channelIdentity';
import type { AgentChannelRecord } from '~/models/channel';
import { createSlackAssistantContextModel } from '~/models/slackAssistantContext';
import { createSlackUserPreferenceModel } from '~/models/slackUserPreference';
import { getTenantId, SYSTEM_TENANT_ID } from '~/config/tenantContext';
import { createChannelIdentityModel } from '~/models/channelIdentity';
import { createSlackWorkspaceModel } from '~/models/slackWorkspace';
import { createResponseScopeModel } from '~/models/responseScope';
import { createChannelScopeModel } from '~/models/channelScope';
import { isSlackWorkspaceActive } from './slackWorkspaceScope';
import { createSlackRouteModel } from '~/models/slackRoute';
import { createAgentChannelModel } from '~/models/channel';
import { slackIdentityFilter } from './channelProvider';
import { responseScopeKeys } from './responseScope';
import { isChannelOwnerOpen } from './channelOwner';
import { restoreRoute } from './slackRouteScope';

export function assertChannelTenant(tenantId: string | undefined): void {
  const current = getTenantId();
  if (current && current !== SYSTEM_TENANT_ID && current !== (tenantId || '_'))
    throw new TypeError('Channel tenant does not match authenticated scope');
}

const key = (tenantId: string | undefined, channelId: string) =>
  createHash('sha256')
    .update(JSON.stringify([tenantId || '_', channelId]))
    .digest('hex');

export async function initializeChannelScope(
  mongoose: typeof import('mongoose'),
  tenantId: string | undefined,
  channelId: string,
): Promise<void> {
  assertChannelTenant(tenantId);
  const model = createChannelScopeModel(mongoose);
  const _id = key(tenantId, channelId);
  try {
    await model.updateOne(
      { _id },
      { $setOnInsert: { closed: false, revision: 0 } },
      { upsert: true },
    );
  } catch (error) {
    if (
      !(error instanceof mongoose.mongo.MongoServerError) ||
      error.code !== 11000 ||
      !(await model.exists({ _id }))
    )
      throw error;
  }
}

export async function isChannelScopeClosed(
  mongoose: typeof import('mongoose'),
  tenantId: string | undefined,
  channelId: string,
): Promise<boolean> {
  assertChannelTenant(tenantId);
  const closed = await createChannelScopeModel(mongoose)
    .exists({ _id: key(tenantId, channelId), closed: true })
    .read('primary');
  return closed != null;
}

interface ChannelAuthority {
  tenantId?: string;
  channelId: string;
  agentId: string;
  channelRevision: string;
  teamId?: string;
  appId?: string;
  principal?: { userId: string; linkId?: string; linkRevision?: string };
  externalUserId?: string;
  now?: number;
}

type ChannelParent = Pick<
  AgentChannelRecord,
  'createdBy' | 'tenantId' | 'credentialMode' | 'workspaceId' | 'slack'
>;

async function findParent(
  mongoose: typeof import('mongoose'),
  authority: ChannelAuthority,
): Promise<ChannelParent | null> {
  return createAgentChannelModel(mongoose)
    .findOne({
      tenantId:
        !authority.tenantId || authority.tenantId === '_'
          ? { $in: [null, ''] }
          : authority.tenantId,
      channelId: authority.channelId,
      type: 'slack',
      agentId: authority.agentId,
      revision:
        authority.channelRevision === authority.channelId
          ? { $in: [null, authority.channelRevision] }
          : authority.channelRevision,
      status: 'active',
    })
    .select('createdBy tenantId credentialMode workspaceId slack')
    .read('primary')
    .lean();
}

/** The workspace that has to be active too; for a channel with its own app, whether it fits. */
function installation(parent: ChannelParent, authority: ChannelAuthority) {
  if (parent.workspaceId)
    return (
      parent.credentialMode === 'per_user' && {
        workspaceId: parent.workspaceId,
        tenantId: parent.tenantId,
        teamId: authority.teamId,
        appId: authority.appId,
      }
    );
  return (
    (authority.teamId === undefined || parent.slack?.teamId === authority.teamId) &&
    (authority.appId === undefined || parent.slack?.appId === authority.appId)
  );
}

async function resolveParentAppId(
  mongoose: typeof import('mongoose'),
  parent: ChannelParent,
): Promise<string | null> {
  if (parent.workspaceId) {
    const workspace = await createSlackWorkspaceModel(mongoose)
      .findOne({
        workspaceId: parent.workspaceId,
        tenantId: !parent.tenantId || parent.tenantId === '_' ? null : parent.tenantId,
        status: 'active',
      })
      .select('appId')
      .read('primary')
      .lean();
    return workspace?.appId ?? null;
  }
  return parent.slack?.appId ?? null;
}

// Internal safety bound on unresolved live candidates. Never authorize from a partial set.
export const MAX_WORKSPACE_IDENTITY_ROWS = 100;

/** Resolve legacy origins in two batches, preserving the order of the candidate links. */
export async function validLegacyOrigins(
  mongoose: typeof import('mongoose'),
  tenantId: string,
  records: readonly Pick<ChannelIdentityRecord, 'identity' | 'userId'>[],
  appId: string,
): Promise<boolean[]> {
  assertChannelTenant(tenantId);
  if (!records.length) return [];
  const channelIds = records.map(({ identity }) => identity.channelId);
  const [closed, parents] = await Promise.all([
    createChannelScopeModel(mongoose)
      .find({ _id: { $in: channelIds.map((id) => key(tenantId, id)) }, closed: true })
      .select('_id')
      .read('primary')
      .lean(),
    createAgentChannelModel(mongoose)
      .find({
        tenantId: !tenantId || tenantId === '_' ? { $in: [null, ''] } : tenantId,
        channelId: { $in: channelIds },
        type: 'slack',
        status: { $in: ['active', 'disabled'] },
      })
      .select('channelId revision agentId createdBy tenantId credentialMode workspaceId slack')
      .read('primary')
      .lean(),
  ]);
  if (!parents.length) return records.map(() => false);
  const ownerKey = (parent: ChannelParent) =>
    responseScopeKeys({ userId: parent.createdBy, tenantId: parent.tenantId || undefined }, '')[0];
  const workspaceIds = parents.flatMap((parent) =>
    parent.workspaceId ? [parent.workspaceId] : [],
  );
  const [owners, workspaces] = await Promise.all([
    createResponseScopeModel(mongoose)
      .find({ _id: { $in: parents.map(ownerKey) }, closed: false })
      .select('_id')
      .read('primary')
      .lean(),
    workspaceIds.length
      ? createSlackWorkspaceModel(mongoose)
          .find({
            workspaceId: { $in: workspaceIds },
            tenantId: !tenantId || tenantId === '_' ? null : tenantId,
            status: 'active',
            appId,
          })
          .select('workspaceId teamId')
          .read('primary')
          .lean()
      : [],
  ]);
  const closedKeys = new Set(closed.map((row) => row._id));
  const openKeys = new Set(owners.map((row) => row._id));
  const channels = new Map(parents.map((parent) => [parent.channelId, parent]));
  const teams = new Map(workspaces.map((row) => [row.workspaceId, row.teamId]));
  return records.map(({ identity, userId }) => {
    const { channelId, channelRevision, agentId, teamId } = identity;
    const parent = channels.get(channelId);
    if (!parent || closedKeys.has(key(tenantId, channelId)) || !openKeys.has(ownerKey(parent)))
      return false;
    if (parent.agentId !== agentId || (parent.revision ?? channelId) !== channelRevision)
      return false;
    if (parent.workspaceId)
      return parent.credentialMode === 'per_user' && teams.get(parent.workspaceId) === teamId;
    return (
      parent.slack?.teamId === teamId &&
      parent.slack?.appId === appId &&
      (parent.credentialMode !== 'shared' || userId === parent.createdBy)
    );
  });
}

async function isPrincipalLinked(
  mongoose: typeof import('mongoose'),
  authority: ChannelAuthority,
  parent: ChannelParent,
): Promise<boolean> {
  const principal = authority.principal;
  if (!principal) return true;
  if (principal.linkId === undefined && principal.linkRevision === undefined)
    return parent.credentialMode === 'shared';
  if (
    !principal.linkId ||
    principal.linkRevision === undefined ||
    authority.now === undefined ||
    !authority.teamId ||
    !authority.externalUserId
  )
    return false;
  const expectedAppId = authority.appId ?? (await resolveParentAppId(mongoose, parent));
  if (!expectedAppId) return false;
  const tenantId = authority.tenantId || '_';
  const identities = createChannelIdentityModel(mongoose);
  const [record, conflictCandidates] = await Promise.all([
    identities
      .findOne({
        tenantId,
        linkId: principal.linkId,
        revision: principal.linkRevision,
        userId: principal.userId,
        state: 'active',
        expiresAtMs: { $gt: authority.now },
        'identity.tenantId': tenantId,
        ...slackIdentityFilter,
        'identity.teamId': authority.teamId,
        'identity.externalUserId': authority.externalUserId,
      })
      .select('scope identity userId')
      .read('primary')
      .lean(),
    identities
      .find({
        tenantId,
        ...slackIdentityFilter,
        'identity.teamId': authority.teamId,
        'identity.externalUserId': authority.externalUserId,
        state: 'active',
        expiresAtMs: { $gt: authority.now },
        userId: { $ne: principal.userId },
        'identity.appId': { $in: [null, expectedAppId] },
      })
      .select('scope identity userId')
      .limit(MAX_WORKSPACE_IDENTITY_ROWS + 1)
      .read('primary')
      .lean(),
  ]);
  if (!record || conflictCandidates.length > MAX_WORKSPACE_IDENTITY_ROWS) return false;
  if (record.scope === 'workspace') {
    if (record.identity.appId !== expectedAppId) return false;
  } else if (
    record.identity.channelId !== authority.channelId ||
    record.identity.channelRevision !== authority.channelRevision ||
    record.identity.agentId !== authority.agentId
  ) {
    if (!(await validLegacyOrigins(mongoose, tenantId, [record], expectedAppId))[0]) {
      return false;
    }
  }
  if (
    conflictCandidates.some(
      (candidate) => candidate.scope === 'workspace' && candidate.identity.appId === expectedAppId,
    )
  )
    return false;
  const conflicts = await validLegacyOrigins(
    mongoose,
    tenantId,
    conflictCandidates.filter((candidate) => candidate.scope !== 'workspace'),
    expectedAppId,
  );
  return !conflicts.some(Boolean);
}

/**
 * Whether the channel, its creator, its workspace and the person may start work now. This only
 * reads: a writer that has to exclude a disconnect or a deletion stores its own row first and
 * asks afterwards.
 */
export async function hasChannelAuthority(
  mongoose: typeof import('mongoose'),
  authority: ChannelAuthority,
): Promise<boolean> {
  const [closed, parent] = await Promise.all([
    isChannelScopeClosed(mongoose, authority.tenantId, authority.channelId),
    findParent(mongoose, authority),
  ]);
  if (closed || !parent) return false;
  const installed = installation(parent, authority);
  if (!installed) return false;
  const creator = { userId: parent.createdBy, tenantId: parent.tenantId || undefined };
  const facts = await Promise.all([
    isChannelOwnerOpen(mongoose, creator),
    installed === true || isSlackWorkspaceActive(mongoose, installed),
    isPrincipalLinked(mongoose, authority, parent),
  ]);
  return facts.every(Boolean);
}

export async function closeChannelScope(
  mongoose: typeof import('mongoose'),
  tenantId: string | undefined,
  channelId: string,
): Promise<void> {
  assertChannelTenant(tenantId);
  const model = createChannelScopeModel(mongoose);
  const filter = { _id: key(tenantId, channelId) };
  try {
    await model.updateOne(
      filter,
      { $set: { closed: true }, $setOnInsert: { revision: 0 } },
      { upsert: true },
    );
  } catch (error) {
    if (!(error instanceof mongoose.mongo.MongoServerError) || error.code !== 11000) throw error;
    await model.updateOne(filter, { $set: { closed: true } });
  }
}

/**
 * The first write ends the channel: without an active parent nothing has authority. Its scope is
 * closed before its rows are deleted, so a writer that stores a row later finds it closed. Every
 * step can be repeated, and the cleanup does so for a channel that stays `deleting`.
 */
export async function retireAgentChannel(
  mongoose: typeof import('mongoose'),
  connection: { tenantId?: string; channelId: string; createdBy: string },
  redactCredentials = false,
): Promise<AgentChannelRecord | null> {
  const { tenantId, channelId, createdBy } = connection;
  assertChannelTenant(tenantId);
  const partition = tenantId || { $in: [null, ''] };
  const deleting = await createAgentChannelModel(mongoose)
    .findOneAndUpdate(
      { channelId, createdBy, tenantId: partition },
      {
        $set: { status: 'deleting' },
        ...(redactCredentials && {
          $unset: { encryptedBotToken: '', encryptedSigningSecret: '' },
        }),
      },
      { returnDocument: 'after' },
    )
    .select('+encryptedBotToken +encryptedSigningSecret')
    .lean();
  if (!deleting) return null;
  await closeChannelScope(mongoose, tenantId, channelId);
  const routes = createSlackRouteModel(mongoose);
  const own = { tenantId: partition, channelId };
  const unchecked = await routes
    .find({ ...own, unchecked: true })
    .read('primary')
    .lean();
  // An assignment that this deletion overtakes must not cost the previous channel its route.
  for (const route of unchecked) await restoreRoute(mongoose, route);
  // One that stores its route only now finds the scope closed and takes it back itself, and after a
  // stop the cleanup does. Until then messages follow the route it replaces.
  await routes.deleteMany({ ...own, 'replaced.channelId': { $in: [null, channelId] } });
  const identities = createChannelIdentityModel(mongoose);
  // A workspace link outlives the channel it was made in, so it keeps what that channel proved.
  if (deleting.slack && isSlackAppVerified(deleting))
    await identities.updateMany(
      {
        tenantId: tenantId || '_',
        scope: 'workspace',
        'identity.teamId': deleting.slack.teamId,
        'identity.appId': deleting.slack.appId,
        originChannelId: channelId,
      },
      { $set: { originAppVerified: true } },
    );
  await identities.deleteMany({
    tenantId: tenantId || '_',
    'identity.channelId': channelId,
    scope: { $ne: 'workspace' },
  });
  await createSlackAssistantContextModel(mongoose).deleteMany({
    tenantId: tenantId || '_',
    channelId,
  });
  await createSlackUserPreferenceModel(mongoose).deleteMany({
    tenantId: tenantId || '_',
    channelId,
  });
  return deleting;
}

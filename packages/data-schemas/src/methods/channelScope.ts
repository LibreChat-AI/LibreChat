import { createHash } from 'node:crypto';
import type { ClientSession } from 'mongoose';
import type { AgentChannelRecord } from '~/models/channel';
import { isSlackWorkspaceActive, touchSlackWorkspace } from './slackWorkspaceScope';
import { isChannelOwnerOpen, touchChannelOwnerAdmission } from './channelOwner';
import { getTenantId, SYSTEM_TENANT_ID } from '~/config/tenantContext';
import { createChannelIdentityModel } from '~/models/channelIdentity';
import { createChannelScopeModel } from '~/models/channelScope';
import { createSlackRouteModel } from '~/models/slackRoute';
import { createAgentChannelModel } from '~/models/channel';
import { slackIdentityFilter } from './channelProvider';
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

/** Must share the transaction that inserts or mutates channel-owned private data. */
export async function touchChannelScope(
  mongoose: typeof import('mongoose'),
  tenantId: string | undefined,
  channelId: string,
  session: ClientSession,
): Promise<boolean> {
  assertChannelTenant(tenantId);
  const result = await createChannelScopeModel(mongoose).updateOne(
    { _id: key(tenantId, channelId), closed: false },
    { $inc: { revision: 1 } },
    { session },
  );
  return result.matchedCount === 1;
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
  session?: ClientSession,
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
    .session(session ?? null)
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

async function isPrincipalLinked(
  mongoose: typeof import('mongoose'),
  authority: ChannelAuthority,
  parent: ChannelParent,
  session?: ClientSession,
): Promise<boolean> {
  const principal = authority.principal;
  if (!principal) return true;
  if (principal.linkId === undefined && principal.linkRevision === undefined)
    return parent.credentialMode === 'shared';
  if (!principal.linkId || principal.linkRevision === undefined || authority.now === undefined)
    return false;
  return Boolean(
    await createChannelIdentityModel(mongoose)
      .exists({
        tenantId: authority.tenantId || '_',
        linkId: principal.linkId,
        revision: principal.linkRevision,
        userId: principal.userId,
        state: 'active',
        expiresAtMs: { $gt: authority.now },
        'identity.tenantId': authority.tenantId || '_',
        'identity.channelId': authority.channelId,
        'identity.channelRevision': authority.channelRevision,
        'identity.agentId': authority.agentId,
        ...slackIdentityFilter,
        'identity.teamId': authority.teamId,
        'identity.externalUserId': authority.externalUserId,
      })
      .read('primary')
      .session(session ?? null),
  );
}

/** Read canonical authority only after joining the same fence as every parent mutation. */
export async function touchChannelAuthority(
  mongoose: typeof import('mongoose'),
  authority: ChannelAuthority,
  session: ClientSession,
): Promise<boolean> {
  if (!(await touchChannelScope(mongoose, authority.tenantId, authority.channelId, session)))
    return false;
  const parent = await findParent(mongoose, authority, session);
  if (
    !parent ||
    !(await touchChannelOwnerAdmission(
      mongoose,
      { userId: parent.createdBy, tenantId: parent.tenantId || undefined },
      session,
    ))
  )
    return false;
  const installed = installation(parent, authority);
  if (!installed) return false;
  if (installed !== true && !(await touchSlackWorkspace(mongoose, installed, session)))
    return false;
  return isPrincipalLinked(mongoose, authority, parent, session);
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
      { new: true },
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
  await createChannelIdentityModel(mongoose).deleteMany({
    tenantId: tenantId || '_',
    'identity.channelId': channelId,
  });
  return deleting;
}

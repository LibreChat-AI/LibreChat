import { nanoid } from 'nanoid';
import { Types } from 'mongoose';
import {
  PermissionBits,
  PrincipalModel,
  PrincipalType,
  ResourceType,
} from 'librechat-data-provider';
import type { SlackBotManager } from 'librechat-data-provider';
import type { SlackWorkspaceRecord } from '~/models/slackWorkspace';
import type { IUser } from '~/types';
import { isChannelOwnerClosed, openChannelOwner } from './channelOwner';
import { getTenantId, SYSTEM_TENANT_ID } from '~/config/tenantContext';
import { createSlackWorkspaceModel } from '~/models/slackWorkspace';
import { createResponseScopeModel } from '~/models/responseScope';
import { createChannelIndexGate } from './channelIndexes';
import { CONTENTION_ATTEMPTS } from '~/utils/contention';
import { createAclEntryModel } from '~/models/aclEntry';
import { buildUserSearchFilter } from '~/utils/search';
import { permissionBitSupersets } from './aclEntry';
import { createUserModel } from '~/models/user';

export type BotManagerWriteResult =
  | { ok: true; revision: string }
  | { ok: false; code: 'workspace_changed' | 'manager_unavailable' | 'principal_unavailable' };

export interface BotManagerUpdate {
  workspaceId: string;
  revision: string;
  userIds: string[];
  actorId: string;
  maxManagers: number;
}

interface SlackBotAccess {
  /** The workspaces that this person manages. */
  allowedResources(userId: string): Promise<Set<string>>;
  /** Decides for the workspace as it was read, so a decision that counts needs a fresh one. */
  allows(record: Workspace, userId: string): Promise<boolean>;
  read(workspaceId: string): Promise<{ revision: string; managers: SlackBotManager[] } | null>;
  search(workspaceId: string, query: string, limit: number): Promise<SlackBotManager[] | null>;
  set(input: BotManagerUpdate): Promise<BotManagerWriteResult>;
}

type Workspace = Pick<
  SlackWorkspaceRecord,
  'workspaceId' | 'tenantId' | 'revision' | 'managers'
> & { _id: Types.ObjectId };

/** The managers that the workspace names itself; undefined if only its permission entries do. */
export function listedManagers({
  managers,
  revision,
}: Pick<SlackWorkspaceRecord, 'managers' | 'revision'>): string[] | undefined {
  return managers?.revision === revision ? managers.userIds : undefined;
}

/**
 * How long a new permission entry lasts before its list is confirmed as the current one. Not a
 * setting: it only has to outlast a few writes. An entry that expires too early is added again.
 */
const UNCONFIRMED_MS = 60_000;

/**
 * Brings the permission entries in line with the list of the workspace and removes deleted
 * accounts from both. It starts over when the workspace changes meanwhile, so the last change
 * decides. The channel cleanup calls it for a server that stopped before it was done. False when
 * the workspace names no managers, because an older server has replaced it.
 */
export async function settleBotManagers(
  mongoose: typeof import('mongoose'),
  _id: Types.ObjectId,
  actorId?: string,
): Promise<boolean> {
  const workspaces = createSlackWorkspaceModel(mongoose);
  const acl = createAclEntryModel(mongoose);
  const own: Types.ObjectId[] = [];
  for (let attempt = 0; attempt < CONTENTION_ATTEMPTS; attempt++) {
    const current = await workspaces.findOne({ _id }).read('primary').lean();
    if (!current) return false;
    const { revision, tenantId } = current;
    const userIds = listedManagers(current);
    // After a missed attempt the entries need another look, even if someone else was done before.
    if (attempt === 0 && !current.unchecked) return userIds != null;
    if (userIds) {
      const entries = {
        resourceType: ResourceType.SLACK_BOT,
        resourceId: _id,
        tenantId: tenantId ?? null,
      };
      const principals = userIds.map((id) => new Types.ObjectId(id));
      const [present, valid] = await Promise.all([
        acl.find(entries).select('_id').read('primary').lean(),
        acl
          .find({ ...entries, ...activeGrant(), principalId: { $in: principals } })
          .sort({ _id: 1 })
          .select('principalId expiredAt')
          .read('primary')
          .lean(),
      ]);
      // An older server changes the revision and its entries in one transaction. While the revision
      // is the same, the entries found are none of a newer change, and only these are removed.
      if (!(await workspaces.exists({ _id, revision }).read('primary'))) continue;
      // Two changes at the same time may have added the same person twice.
      const known = new Map(valid.map((entry) => [String(entry.principalId), entry]));
      const kept = [...known.values()];
      const keptIds = new Set(kept.map((entry) => String(entry._id)));
      const obsolete = present.map((entry) => entry._id).filter((id) => !keptIds.has(String(id)));
      if (obsolete.length) await acl.deleteMany({ _id: { $in: obsolete } });
      const unconfirmed = kept.filter(({ expiredAt }) => expiredAt).map((entry) => entry._id);
      const missing = userIds.filter((id) => !known.has(id));
      if (missing.length) {
        const added = await acl.insertMany(
          missing.map((id) => ({
            tenantId,
            resourceType: ResourceType.SLACK_BOT,
            resourceId: _id,
            principalType: PrincipalType.USER,
            principalId: new Types.ObjectId(id),
            principalModel: PrincipalModel.USER,
            permBits: PermissionBits.VIEW | PermissionBits.EDIT,
            ...(actorId && { grantedBy: new Types.ObjectId(actorId) }),
            grantedAt: new Date(),
            // Another server may have settled a newer list already and not look again.
            expiredAt: new Date(Date.now() + UNCONFIRMED_MS),
          })),
        );
        own.push(...added.map((entry) => entry._id));
        unconfirmed.push(...own);
      }
      // An account closes before its entries are erased, so a late entry is found here.
      const closed = await Promise.all(
        userIds.map((userId) =>
          isChannelOwnerClosed(mongoose, { userId, tenantId: tenantId || undefined }),
        ),
      );
      const gone = userIds.filter((_, index) => closed[index]);
      if (gone.length) await eraseBotManagers(mongoose, { tenantId, userIds: gone });
      if (unconfirmed.length) {
        // A write, so that an older server's transaction either comes first and is noticed here, or
        // finds these entries and replaces them. A newer list here is settled after them anyway.
        const confirmed = await workspaces.updateOne(
          { _id, revision },
          { $inc: { authorityWrites: 1 } },
        );
        if (!confirmed.matchedCount) continue;
        await acl.updateMany({ _id: { $in: unconfirmed } }, { $unset: { expiredAt: 1 } });
      }
    } else if (own.length) {
      // An older server has decided meanwhile, and its entries are the only ones that count.
      await acl.deleteMany({ _id: { $in: own } });
    }
    const settled = await workspaces.updateOne({ _id, revision }, { $unset: { unchecked: 1 } });
    if (settled.matchedCount) return userIds != null;
  }
  throw new Error('Slack workspace is contended');
}

/** Removes deleted accounts from the bot management of their organization. */
export async function eraseBotManagers(
  mongoose: typeof import('mongoose'),
  { tenantId, userIds }: { tenantId?: string; userIds: string[] },
): Promise<void> {
  const partition = tenantId || { $in: [null, ''] };
  await createSlackWorkspaceModel(mongoose).updateMany(
    { tenantId: partition, 'managers.userIds': { $in: userIds } },
    { $pull: { 'managers.userIds': { $in: userIds } } },
  );
  await createAclEntryModel(mongoose).deleteMany({
    tenantId: partition,
    resourceType: ResourceType.SLACK_BOT,
    principalType: PrincipalType.USER,
    principalId: {
      $in: userIds.filter((id) => Types.ObjectId.isValid(id)).map((id) => new Types.ObjectId(id)),
    },
  });
}

/** An entry that allows managing a bot now. */
const activeGrant = () => ({
  principalType: PrincipalType.USER,
  permBits: { $in: permissionBitSupersets(PermissionBits.EDIT) },
  $or: [{ expiredAt: { $exists: false } }, { expiredAt: null }, { expiredAt: { $gt: new Date() } }],
});

/** Only installation-admin routes change who manages a bot. */
export function createSlackBotAccess(mongoose: typeof import('mongoose')): SlackBotAccess {
  const workspaces = createSlackWorkspaceModel(mongoose);
  const acl = createAclEntryModel(mongoose);
  const users = createUserModel(mongoose);
  const manager = (user: Pick<IUser, '_id' | 'name' | 'email' | 'avatar'>): SlackBotManager => ({
    id: String(user._id),
    name: user.name,
    email: user.email,
    avatar: user.avatar,
  });
  const ensureIndexes = createChannelIndexGate(() => [
    workspaces,
    acl,
    createResponseScopeModel(mongoose),
  ]);
  const scope = () => {
    const tenantId = getTenantId();
    if (tenantId === SYSTEM_TENANT_ID) throw new Error('Bot management requires a tenant scope');
    return tenantId || undefined;
  };

  const managerFilter = () => ({
    tenantId: scope() ?? null,
    resourceType: ResourceType.SLACK_BOT,
    ...activeGrant(),
  });

  return {
    async allowedResources(userId) {
      if (!Types.ObjectId.isValid(userId)) return new Set<string>();
      const entries = await acl
        .find({ ...managerFilter(), principalId: new Types.ObjectId(userId) })
        .select('resourceId')
        .read('primary')
        .lean();
      const granted = entries.map((entry) => entry.resourceId);
      const records = await workspaces
        .find({
          tenantId: scope() ?? null,
          $or: [{ 'managers.userIds': userId }, { _id: { $in: granted } }],
        })
        .select('revision managers')
        .read('primary')
        .lean();
      const known = new Set(granted.map(String));
      return new Set(
        records
          .filter(
            (record) => listedManagers(record)?.includes(userId) ?? known.has(`${record._id}`),
          )
          .map((record) => String(record._id)),
      );
    },
    async search(workspaceId, query, limit) {
      const tenantId = scope();
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
        throw new TypeError('Invalid bot manager search page size');
      if (
        !(await workspaces
          .exists({ workspaceId, tenantId: tenantId ?? null, status: 'active' })
          .read('primary'))
      )
        return null;
      const filter = buildUserSearchFilter(query);
      if (!filter) return [];
      const candidates = await users
        .find({
          ...filter,
          tenantId: tenantId ?? null,
          agentTriggerDeletionStartedAt: { $exists: false },
        })
        .select('_id name email avatar')
        .limit(limit)
        .read('primary')
        .lean();
      return candidates.map(manager);
    },
    async allows(record, userId) {
      if (!Types.ObjectId.isValid(userId)) return false;
      const userIds = listedManagers(record);
      if (userIds) return userIds.includes(userId);
      const grant = await acl
        .exists({
          ...managerFilter(),
          resourceId: record._id,
          principalId: new Types.ObjectId(userId),
        })
        .read('primary');
      return grant != null;
    },
    async read(workspaceId) {
      const tenantId = scope();
      const workspace = await workspaces
        .findOne({ workspaceId, tenantId: tenantId ?? null, status: 'active' })
        .read('primary')
        .lean();
      if (!workspace) return null;
      const entries = listedManagers(workspace)
        ? []
        : await acl
            .find({ ...managerFilter(), resourceId: workspace._id })
            .select('principalId')
            .read('primary')
            .lean();
      const userIds =
        listedManagers(workspace) ?? entries.map((entry) => String(entry.principalId ?? ''));
      const records = await users
        .find({
          _id: { $in: userIds.filter((id) => Types.ObjectId.isValid(id)) },
          tenantId: tenantId ?? null,
          agentTriggerDeletionStartedAt: { $exists: false },
        })
        .select('_id name email avatar')
        .read('primary')
        .lean();
      return { revision: workspace.revision, managers: records.map(manager) };
    },
    async set(input) {
      const tenantId = scope();
      const ids = [...new Set(input.userIds.map((id) => id.toLowerCase()))].sort();
      if (
        ids.length > input.maxManagers ||
        ![input.actorId, ...ids].every((id) => Types.ObjectId.isValid(id))
      )
        return { ok: false, code: 'manager_unavailable' };
      await ensureIndexes();
      const subjects = [...new Set([input.actorId, ...ids])].sort();
      const present = await users
        .countDocuments({
          _id: { $in: subjects },
          tenantId: tenantId ?? null,
          agentTriggerDeletionStartedAt: { $exists: false },
        })
        .read('primary');
      if (present !== subjects.length) return { ok: false, code: 'manager_unavailable' };
      const open = await Promise.all(
        subjects.map((userId) => openChannelOwner(mongoose, { userId, tenantId })),
      );
      if (!open.every(Boolean)) return { ok: false, code: 'principal_unavailable' };
      // This write decides: whoever is not on the list manages nothing from here on.
      const revision = nanoid();
      const changed = await workspaces
        .findOneAndUpdate(
          {
            workspaceId: input.workspaceId,
            tenantId: tenantId ?? null,
            revision: input.revision,
            status: 'active',
          },
          { $set: { revision, managers: { revision, userIds: ids }, unchecked: true } },
          { returnDocument: 'after' },
        )
        .lean();
      if (!changed) return { ok: false, code: 'workspace_changed' };
      const listed = await settleBotManagers(mongoose, changed._id, input.actorId);
      return listed ? { ok: true, revision } : { ok: false, code: 'workspace_changed' };
    },
  };
}

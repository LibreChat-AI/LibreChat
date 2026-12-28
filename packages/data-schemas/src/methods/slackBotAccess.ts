import { nanoid } from 'nanoid';
import { Types } from 'mongoose';
import { createHash } from 'node:crypto';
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
import { getTransactionSupport } from '~/utils/transactions';
import { createResourceLockMethods } from './resourceLock';
import { createChannelIndexGate } from './channelIndexes';
import { CONTENTION_ATTEMPTS } from '~/utils/contention';
import { createAclEntryModel } from '~/models/aclEntry';
import { buildUserSearchFilter } from '~/utils/search';
import { permissionBitSupersets } from './aclEntry';
import { createGroupModel } from '~/models/group';
import { withStoredLease } from '~/utils/lease';
import { createUserModel } from '~/models/user';
import logger from '~/config/winston';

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

/** A group, a role or everyone, as one who manages a bot. */
export interface SlackBotShare {
  type: PrincipalType;
  /** The group's id or the role's name; none for everyone. */
  id: string | null;
}

/**
 * Makes the parameters of a write part of the running save, so that the two stand or fall
 * together. For a caller that writes through a service and knows nothing of the database.
 */
export type SlackBotShareJoin = <P extends object>(params: P) => P;

export interface BotSharingUpdate extends BotManagerUpdate {
  /** The groups, roles and everyone to be in effect after this save. */
  granted?: SlackBotShare[];
  /** The groups, roles and everyone that this save takes away. */
  revoked?: SlackBotShare[];
  /** Whether a role still exists under this name, so a concurrent rename is noticed. */
  roleExists?: (name: string) => Promise<boolean>;
  /**
   * Writes the share entries, after what the save takes away is out of effect and before anything
   * new takes effect. `held` is everything out of effect: its entries go unless granted again.
   */
  write?: (held: SlackBotShare[], join: SlackBotShareJoin) => Promise<void>;
}

/**
 * A save that failed after it began to write. `workspace_changed`: the transaction was undone and
 * nothing changed. `incomplete`: what was taken away stays away, and nothing new is in effect.
 */
export class SlackBotSharingError extends Error {
  readonly cause?: unknown;

  constructor(
    readonly code: 'workspace_changed' | 'incomplete',
    cause?: unknown,
  ) {
    super(`Saving who manages a Slack bot failed: ${code}`);
    this.name = 'SlackBotSharingError';
    this.cause = cause;
  }
}

/**
 * Marks the revision a save holds while it writes entries. Another save may build on it only once
 * that save is over, so it has to take the same lock first.
 */
const SAVING = 'saving-';

/** One share as a save names it; also how a held group or everyone is named on the workspace. */
export function slackShareKey(type: string, id?: string | null): string {
  const value = id == null ? '' : String(id);
  return `${type}:${type === PrincipalType.GROUP ? value.toLowerCase() : value}`;
}

/*
 * A role is renamed in place and its entries move to the new name, so an unfinished save never
 * holds a role by name. It marks the roles held and names, by their own ids, the role entries that
 * stay in effect: the one to be taken off and the one not added yet are both left out.
 */
const ROLES_HELD = 'roles';
const KEPT = 'kept:';

const isRoleHold = (key: string) => key === ROLES_HELD || key.startsWith(KEPT);

/** Whether an unfinished save, by what it holds on the workspace, puts an entry out of effect. */
export function isSlackShareHeld(
  revoking: readonly string[],
  entry: {
    _id?: string;
    principalType: string;
    principalId?: string | null;
  },
): boolean {
  if (entry.principalType === PrincipalType.ROLE) {
    return revoking.includes(ROLES_HELD) && !revoking.includes(`${KEPT}${entry._id}`);
  }
  return revoking.includes(slackShareKey(entry.principalType, entry.principalId));
}

const shareOf = (key: string): SlackBotShare => {
  const split = key.indexOf(':');
  return {
    type: key.slice(0, split) as PrincipalType,
    id: key.slice(split + 1) || null,
  };
};

/**
 * Whether a held share names something whose entry can be removed. One that does not is dropped,
 * or every later save would fail on it.
 */
function canRemove(key: string): boolean {
  const { type, id } = shareOf(key);
  if (type === PrincipalType.PUBLIC) return id == null;
  if (type === PrincipalType.ROLE) return Boolean(id?.trim());
  return type === PrincipalType.GROUP && /^[a-f\d]{24}$/.test(id ?? '');
}

/** The single people who manage a connected workspace, and where its other managers are filed. */
export interface SlackBotSharing {
  revision: string;
  managers: SlackBotManager[];
  /** The resource id of the entries for its groups, roles and everyone. */
  resourceId: string;
  /** What an unfinished save holds out of effect; `isSlackShareHeld` reads it. */
  revoking: string[];
}

interface SlackBotAccess {
  /** The workspaces that this person manages. */
  allowedResources(userId: string): Promise<Set<string>>;
  /** Decides for the workspace as it was read, so a decision that counts needs a fresh one. */
  allows(record: Workspace, userId: string): Promise<boolean>;
  read(workspaceId: string): Promise<{ revision: string; managers: SlackBotManager[] } | null>;
  sharing(workspaceId: string): Promise<SlackBotSharing | null>;
  /** Removes the groups, roles and everyone of a workspace that is no longer connected. */
  unshare(workspaceId: string): Promise<void>;
  search(workspaceId: string, query: string, limit: number): Promise<SlackBotManager[] | null>;
  /** Saves who manages a bot. `ok: false` means that nothing was written. */
  set(input: BotSharingUpdate): Promise<BotManagerWriteResult>;
}

type Workspace = Pick<
  SlackWorkspaceRecord,
  'workspaceId' | 'tenantId' | 'revision' | 'managers' | 'status' | 'removedAt' | 'revoking'
> & { _id: Types.ObjectId };

const SHARED_WITH = [PrincipalType.GROUP, PrincipalType.ROLE, PrincipalType.PUBLIC];

/**
 * Where the groups, roles and everyone who manage a workspace are filed. It follows `workspaceId`,
 * which a workspace keeps while it stays connected and gets anew when it is connected again after a
 * disconnect or removal. It is never the row's own id: `settleBotManagers`, also that of an older
 * server, removes every entry under that id which is not a single person on the list.
 */
export function shareId(workspaceId: string): Types.ObjectId {
  const hash = createHash('sha256').update(`slack-bot-share:${workspaceId}`).digest();
  return new Types.ObjectId(hash.subarray(0, 12));
}

/** Removes the groups, roles and everyone of workspaces whose connection has ended. */
export async function eraseBotShares(
  mongoose: typeof import('mongoose'),
  { tenantId, workspaceIds }: { tenantId?: string; workspaceIds: string[] },
): Promise<void> {
  if (!workspaceIds.length) return;
  await createAclEntryModel(mongoose).deleteMany({
    tenantId: tenantId || { $in: [null, ''] },
    resourceType: ResourceType.SLACK_BOT,
    resourceId: { $in: workspaceIds.map(shareId) },
  });
}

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
    const { revision, tenantId, workspaceId, status } = current;
    const userIds = listedManagers(current);
    // After a missed attempt the entries need another look, even if someone else was done before.
    if (attempt === 0 && !current.unchecked) return userIds != null;
    // A disconnect that stopped before it removed these is finished here.
    if (status !== 'active')
      await eraseBotShares(mongoose, { tenantId, workspaceIds: [workspaceId] });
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
  ...editGrant(),
});

const editGrant = () => ({
  permBits: { $in: permissionBitSupersets(PermissionBits.EDIT) },
  $or: [{ expiredAt: { $exists: false } }, { expiredAt: null }, { expiredAt: { $gt: new Date() } }],
});

/** Only installation-admin routes change who manages a bot. */
export function createSlackBotAccess(mongoose: typeof import('mongoose')): SlackBotAccess {
  const workspaces = createSlackWorkspaceModel(mongoose);
  const acl = createAclEntryModel(mongoose);
  const users = createUserModel(mongoose);
  const groups = createGroupModel(mongoose);
  const locks = createResourceLockMethods(mongoose);
  let transactions: boolean | null = null;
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

  /** The entries in effect for the groups, roles and everyone of these workspaces. */
  async function shareEntries(records: Workspace[]) {
    if (!records.length) return [];
    const filed = new Map(records.map((record) => [`${shareId(record.workspaceId)}`, record]));
    const entries = await acl
      .find({
        tenantId: scope() ?? null,
        resourceType: ResourceType.SLACK_BOT,
        resourceId: { $in: [...filed.keys()].map((id) => new Types.ObjectId(id)) },
        principalType: { $in: SHARED_WITH },
        ...editGrant(),
      })
      .select('resourceId principalType principalId')
      .read('primary')
      .lean();
    return entries.flatMap((entry) => {
      const record = filed.get(String(entry.resourceId));
      const { principalType, principalId } = entry;
      return !record ||
        isSlackShareHeld(record.revoking ?? [], {
          _id: String(entry._id),
          principalType: entry.principalType,
          principalId: entry.principalId == null ? null : String(entry.principalId),
        })
        ? []
        : [
            {
              workspace: String(record._id),
              id: String(entry._id),
              type: principalType,
              key: slackShareKey(principalType, principalId == null ? null : String(principalId)),
            },
          ];
    });
  }

  /**
   * The one decision of who manages which bot, for the workspaces as they were read. A person on the
   * list of a workspace does, and so does whoever a connected workspace is shared with, as long as
   * their account is not being deleted. Role and groups are read now, so leaving either counts with
   * the next request, and once for all workspaces together. Slack administrators are decided by
   * their capabilities, beside this.
   */
  async function manageable(userId: string, records: Workspace[]): Promise<Set<string>> {
    const managed = new Set<string>();
    if (!Types.ObjectId.isValid(userId)) return managed;
    const tenantId = scope() ?? null;
    const unlisted: Types.ObjectId[] = [];
    const others: Workspace[] = [];
    for (const record of records) {
      const userIds = listedManagers(record);
      if (userIds?.includes(userId)) {
        managed.add(String(record._id));
        continue;
      }
      if (!userIds) unlisted.push(record._id);
      if (record.status === 'active' && !record.removedAt) others.push(record);
    }
    const [entries, shares] = await Promise.all([
      unlisted.length
        ? acl
            .find({
              ...managerFilter(),
              resourceId: { $in: unlisted },
              principalId: new Types.ObjectId(userId),
            })
            .select('resourceId')
            .read('primary')
            .lean()
        : [],
      shareEntries(others),
    ]);
    for (const entry of entries) managed.add(String(entry.resourceId));
    if (!managed.size && !shares.length) return managed;
    const user = await users
      .findOne({ _id: userId, tenantId, agentTriggerDeletionStartedAt: { $exists: false } })
      .select('role idOnTheSource')
      .read('primary')
      .lean();
    if (!user) return new Set<string>();
    const member = shares.some((share) => share.type === PrincipalType.GROUP)
      ? await groups
          .find({ tenantId, memberIds: user.idOnTheSource || userId })
          .select('_id')
          .read('primary')
          .lean()
      : [];
    const held = new Set(
      member.map((group) => slackShareKey(PrincipalType.GROUP, String(group._id))),
    );
    held.add(slackShareKey(PrincipalType.PUBLIC));
    if (user.role) held.add(slackShareKey(PrincipalType.ROLE, user.role));
    for (const share of shares) if (held.has(share.key)) managed.add(share.workspace);
    return managed;
  }

  /** The list of a workspace; one written before lists were stored there has only its entries. */
  async function listOf(workspace: Workspace): Promise<string[]> {
    const listed = listedManagers(workspace);
    if (listed) return listed;
    const entries = await acl
      .find({ ...managerFilter(), resourceId: workspace._id })
      .select('principalId')
      .read('primary')
      .lean();
    return entries.map((entry) => String(entry.principalId ?? ''));
  }

  async function read(workspaceId: string): Promise<{
    _id: Types.ObjectId;
    revision: string;
    revoking: string[];
    managers: SlackBotManager[];
  } | null> {
    const tenantId = scope();
    const workspace = await workspaces
      .findOne({ workspaceId, tenantId: tenantId ?? null, status: 'active' })
      .read('primary')
      .lean();
    if (!workspace) return null;
    const userIds = await listOf(workspace);
    const records = await users
      .find({
        _id: { $in: userIds.filter((id) => Types.ObjectId.isValid(id)) },
        tenantId: tenantId ?? null,
        agentTriggerDeletionStartedAt: { $exists: false },
      })
      .select('_id name email avatar')
      .read('primary')
      .lean();
    const { _id, revision, revoking = [] } = workspace;
    return { _id, revision, revoking: [...revoking], managers: records.map(manager) };
  }

  const connected = (workspaceId: string) => ({
    workspaceId,
    tenantId: scope() ?? null,
    status: 'active' as const,
  });

  /** A save of the list alone: one write decides, and whoever is not on it manages nothing. */
  async function replaceList(
    input: BotManagerUpdate,
    userIds: string[],
  ): Promise<BotManagerWriteResult> {
    const revision = nanoid();
    const changed = await workspaces
      .findOneAndUpdate(
        { ...connected(input.workspaceId), revision: input.revision },
        { $set: { revision, managers: { revision, userIds }, unchecked: true } },
        { returnDocument: 'after' },
      )
      .lean();
    if (!changed) return { ok: false, code: 'workspace_changed' };
    const listed = await settle(changed._id, input.actorId);
    return listed ? { ok: true, revision } : { ok: false, code: 'workspace_changed' };
  }

  /** The entries for older servers follow a committed list; a failure here does not undo it. */
  async function settle(_id: Types.ObjectId, actorId: string): Promise<boolean> {
    try {
      return await settleBotManagers(mongoose, _id, actorId);
    } catch {
      /* The workspace stays marked, so the maintenance run settles them. */
      logger.warn('[SlackBotAccess] The managers were saved; their entries are settled later');
      return true;
    }
  }

  /**
   * A save that changes shares too, so it cannot be one write. The first write takes the revision
   * and puts out of effect everything taken away, people and shares alike, and every share not in
   * effect yet; then the entries are written; then the last write adds the people and puts the new
   * shares in effect. A transaction makes the three one, and without one a stop halfway leaves
   * less access than chosen.
   */
  async function replaceSharing(
    input: BotSharingUpdate,
    userIds: string[],
    write: NonNullable<BotSharingUpdate['write']>,
    fence: () => Promise<void>,
  ): Promise<BotManagerWriteResult> {
    const own = connected(input.workspaceId);
    transactions = await getTransactionSupport(mongoose, transactions);
    const session = transactions ? await mongoose.startSession() : undefined;
    let claimed = false;
    let saved: { _id: Types.ObjectId; revision: string };
    try {
      session?.startTransaction({ readPreference: 'primary' });
      const current = await workspaces
        .findOne({ ...own, revision: input.revision })
        .session(session ?? null)
        .read('primary')
        .lean();
      const listed = current ? await listOf(current) : [];
      const keys = (shares: SlackBotShare[] = []) =>
        shares.map(({ type, id }) => slackShareKey(type, id));
      const left = (current?.revoking ?? []).filter((key) => !isRoleHold(key));
      const dropped = left.filter((key) => !canRemove(key));
      if (dropped.length) {
        logger.warn(
          `[SlackBotAccess] Dropped ${dropped.length} held share(s) that name nothing to remove`,
        );
      }
      const active = current ? await shareEntries([current]) : [];
      const effective = new Set(active.map((share) => share.key));
      const revoked = new Set(keys(input.revoked));
      const grantingRoles = new Set(
        (input.granted ?? [])
          .filter(({ type, id }) => type === PrincipalType.ROLE && id != null)
          .map(({ id }) => String(id)),
      );
      const revokingRoles = new Set(
        (input.revoked ?? [])
          .filter(({ type, id }) => type === PrincipalType.ROLE && id != null)
          .map(({ id }) => String(id)),
      );
      if (current && input.roleExists) {
        const missing = [...new Set([...grantingRoles, ...revokingRoles])].filter(
          (name) => !effective.has(slackShareKey(PrincipalType.ROLE, name)),
        );
        if (missing.length) {
          const present = await Promise.all(missing.map((name) => input.roleExists!(name)));
          if (!present.every(Boolean)) {
            await session?.abortTransaction();
            return { ok: false, code: 'workspace_changed' };
          }
        }
      }
      const named = [
        ...new Set([
          ...left.filter(canRemove),
          ...revoked,
          ...keys(input.granted).filter((key) => !effective.has(key)),
        ]),
      ].map((key) => ({ key, ...shareOf(key) }));
      const roles = named.filter(({ type }) => type === PrincipalType.ROLE);
      const rolesHeld =
        roles.length > 0 ||
        grantingRoles.size > 0 ||
        current?.revoking?.includes(ROLES_HELD) === true;
      const keptRoles = active.filter(
        ({ type, key }) => type === PrincipalType.ROLE && !revoked.has(key),
      );
      const kept = new Set(keptRoles.map(({ id }) => id));
      const keptRoleNames = new Set(keptRoles.map(({ key }) => shareOf(key).id!));
      const others = named.filter(({ type }) => type !== PrincipalType.ROLE);
      const held = [
        ...others.map(({ key }) => key),
        ...(rolesHeld ? [ROLES_HELD, ...[...kept].map((id) => `${KEPT}${id}`)] : []),
      ];
      const claim = `${SAVING}${nanoid()}`;
      const check = async () => {
        if (session) return;
        await fence();
        if (claimed && !(await workspaces.exists({ ...own, revision: claim }).read('primary')))
          throw new SlackBotSharingError('incomplete');
      };
      await check();
      const taken =
        current &&
        (await workspaces.updateOne(
          { ...own, revision: input.revision },
          {
            $set: {
              revision: claim,
              managers: { revision: claim, userIds: userIds.filter((id) => listed.includes(id)) },
              unchecked: true,
              ...(held.length && { revoking: held }),
            },
          },
          { session },
        ));
      if (!current || !taken?.matchedCount) {
        await session?.abortTransaction();
        return { ok: false, code: 'workspace_changed' };
      }
      claimed = true;
      /* Snapshot held role entries by stable _id so renames before deletion cannot leave them behind. */
      const stored = rolesHeld
        ? await acl
            .find({
              tenantId: own.tenantId,
              resourceType: ResourceType.SLACK_BOT,
              resourceId: shareId(input.workspaceId),
              principalType: PrincipalType.ROLE,
            })
            .select('principalId')
            .session(session ?? null)
            .read('primary')
            .lean()
        : [];
      const heldRoleEntries = stored.filter((entry) => !kept.has(String(entry._id)));
      const dropRoleIds = heldRoleEntries
        .filter((entry) => !grantingRoles.has(String(entry.principalId)))
        .map((entry) => entry._id);
      const regrantedRoleIds = heldRoleEntries
        .filter((entry) => grantingRoles.has(String(entry.principalId)))
        .map((entry) => entry._id);
      const names = new Set([
        ...heldRoleEntries.map((entry) => String(entry.principalId)),
        ...roles.map(({ id }) => String(id)),
      ]);
      if (regrantedRoleIds.length) {
        await check();
        await acl.deleteMany({ _id: { $in: regrantedRoleIds } }, { session });
      }
      await check();
      await write(
        [
          ...others.map(({ type, id }) => ({ type, id })),
          ...[...names].map((id) => ({ type: PrincipalType.ROLE, id })),
        ],
        (params) => (session ? { ...params, session } : params),
      );
      if (dropRoleIds.length) {
        await check();
        await acl.deleteMany({ _id: { $in: dropRoleIds } }, { session });
      }
      if (input.roleExists && grantingRoles.size) {
        const keptObjectIds = [...kept].map((id) => new Types.ObjectId(id));
        const written = await acl
          .find({
            tenantId: own.tenantId,
            resourceType: ResourceType.SLACK_BOT,
            resourceId: shareId(input.workspaceId),
            principalType: PrincipalType.ROLE,
            principalId: { $in: [...grantingRoles] },
            ...(keptObjectIds.length && { _id: { $nin: keptObjectIds } }),
          })
          .select('principalId')
          .session(session ?? null)
          .read('primary')
          .lean();
        const writtenNames = [...new Set(written.map((entry) => String(entry.principalId)))];
        if (writtenNames.length) {
          const alive = await Promise.all(writtenNames.map((name) => input.roleExists!(name)));
          const deadNames = new Set(writtenNames.filter((_, index) => !alive[index]));
          if (deadNames.size) {
            const deadIds = written
              .filter((entry) => deadNames.has(String(entry.principalId)))
              .map((entry) => entry._id);
            await check();
            await acl.deleteMany({ _id: { $in: deadIds } }, { session });
            if ([...deadNames].some((name) => !keptRoleNames.has(name))) {
              if (session) {
                await session.abortTransaction();
                return { ok: false, code: 'workspace_changed' };
              }
              throw new SlackBotSharingError('incomplete');
            }
          }
        }
      }
      const revision = nanoid();
      await check();
      const done = await workspaces.updateOne(
        { ...own, revision: claim },
        {
          $set: { revision, managers: { revision, userIds }, unchecked: true },
          $unset: { revoking: 1 },
        },
        { session },
      );
      if (!done.matchedCount) throw new SlackBotSharingError('incomplete');
      await session?.commitTransaction();
      saved = { _id: current._id, revision };
    } catch (error) {
      if (session?.inTransaction()) await session.abortTransaction();
      if (error instanceof SlackBotSharingError) throw error;
      if (error instanceof mongoose.mongo.MongoError) {
        if (error.hasErrorLabel('TransientTransactionError'))
          throw new SlackBotSharingError('workspace_changed', error);
      }
      if (claimed && !session) throw new SlackBotSharingError('incomplete', error);
      throw error;
    } finally {
      await session?.endSession();
    }
    await settle(saved._id, input.actorId);
    return { ok: true, revision: saved.revision };
  }

  return {
    async allowedResources(userId) {
      const records = await workspaces
        .find({ tenantId: scope() ?? null, removedAt: { $exists: false } })
        .select('workspaceId status revision managers revoking')
        .read('primary')
        .lean();
      return manageable(userId, records);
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
      return (await manageable(userId, [record])).has(String(record._id));
    },
    async read(workspaceId) {
      const current = await read(workspaceId);
      return current && { revision: current.revision, managers: current.managers };
    },
    async sharing(workspaceId) {
      const current = await read(workspaceId);
      if (!current) return null;
      const { revision, managers, revoking } = current;
      return { revision, managers, revoking, resourceId: `${shareId(workspaceId)}` };
    },
    async unshare(workspaceId) {
      const tenantId = scope();
      const connected = await workspaces
        .exists({ workspaceId, tenantId: tenantId ?? null, status: 'active' })
        .read('primary');
      if (!connected) await eraseBotShares(mongoose, { tenantId, workspaceIds: [workspaceId] });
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
      const { write } = input;
      // A list alone, on a finished state, is one write and needs no lock.
      if (!write && !input.revision.startsWith(SAVING)) return replaceList(input, ids);
      const busy = new Error('Who manages this bot is being saved');
      try {
        // One save at a time, so that none builds on what another has half written.
        return await withStoredLease(
          locks,
          `slack-bot-managers:${input.workspaceId}`,
          async (fence) => {
            if (write) return replaceSharing(input, ids, write, fence);
            await fence();
            return replaceList(input, ids);
          },
          {
            busy: () => busy,
            unavailable: () => {
              throw new Error('Slack bot manager lock is unavailable');
            },
            releaseFailure: () =>
              logger.warn('[SlackBotAccess] Could not release the manager lock'),
          },
        );
      } catch (error) {
        if (error === busy) return { ok: false, code: 'workspace_changed' };
        throw error;
      }
    },
  };
}

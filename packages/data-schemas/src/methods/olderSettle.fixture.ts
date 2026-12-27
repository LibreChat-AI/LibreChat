/**
 * `settleBotManagers` and what it calls, copied unchanged from the release before groups, roles and
 * everyone could manage a bot. Older servers keep running it against the same database; the spec
 * beside this file runs it against what a newer server stores. Do not edit it to follow the source.
 */
import { Types } from 'mongoose';
import {
  PermissionBits,
  PrincipalModel,
  PrincipalType,
  ResourceType,
} from 'librechat-data-provider';
import type { SlackWorkspaceRecord } from '~/models/slackWorkspace';
import { createSlackWorkspaceModel } from '~/models/slackWorkspace';
import { CONTENTION_ATTEMPTS } from '~/utils/contention';
import { createAclEntryModel } from '~/models/aclEntry';
import { isChannelOwnerClosed } from './channelOwner';
import { permissionBitSupersets } from './aclEntry';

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

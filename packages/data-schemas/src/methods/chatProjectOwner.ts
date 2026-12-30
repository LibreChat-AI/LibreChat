import {
  PermissionBits,
  PrincipalType,
  PrincipalModel,
  ResourceType,
} from 'librechat-data-provider';
import type { Model } from 'mongoose';
import type { IAccessRole, IAclEntry, IChatProject, IChatProjectDocument } from '~/types';
import { isValidObjectIdString } from '~/utils/objectId';
import { projectFileRefs } from '~/utils/projectFiles';
import { createIndexGate } from '~/utils/gate';

const DUPLICATE_KEY = 11000;

/**
 * Changes a hand-over may lose to before it gives up: each is another edit of the same project
 * that landed between its read and its write. It bounds one request, so it is not a setting.
 */
const MOVE_ATTEMPTS = 10;

/** A time that is always past, so the next read counts the new owner's own chats. */
const RECOUNT = new Date(0);

export interface ChatProjectMove {
  projectId: string;
  /** Who must own the project when it is written. */
  from: string;
  to: string;
  /** `projects.maxProjectsPerUser` as it holds for the new owner. */
  maxProjects?: number;
}

export interface ChatProjectHold {
  projectId: string;
  user: string;
  role: Pick<IAccessRole, '_id' | 'permBits'>;
  grantedBy: string;
}

/** One grant as it was read; any later change moves its time. */
export interface ChatProjectNamedGrant {
  id: string;
  user: string;
  updatedAt?: Date;
}

export type ChatProjectMoveResult =
  | { ok: true }
  /** `not_found`: `from` does not own it (any more), or it is being deleted. `busy`: it was edited all the while. */
  | { ok: false; error: { code: 'not_found' | 'limit' | 'busy' } };

/** What managing projects shows of one: never its description, instructions, files or chats. */
export interface OwnedChatProject {
  id: string;
  name: string;
  createdAt?: Date;
  /** People with a grant of their own, who are the ones it can be handed to. */
  people: number;
  /** Groups, roles and everyone, each counting as one. */
  others: number;
}

export interface OwnedChatProjectsOptions {
  tenantId?: string | null;
  limit: number;
  offset: number;
}

export interface ChatProjectOwnerMethods {
  /** Makes `to` the owner in one conditional write. Grants and permissions are the caller's. */
  moveChatProject(move: ChatProjectMove): Promise<ChatProjectMoveResult>;
  /** Gives a user a grant of its own, whatever they have already, so nobody else changes it. */
  holdChatProject(hold: ChatProjectHold): Promise<ChatProjectNamedGrant>;
  /** The grants these users have by name, as they are now. */
  getChatProjectNamedGrants(projectId: string, users: string[]): Promise<ChatProjectNamedGrant[]>;
  /** Takes back these grants, but none that was changed since it was read. */
  dropChatProjectGrants(grants: ChatProjectNamedGrant[]): Promise<void>;
  /** The people a project is shared with by name, whatever they reach through a group. */
  getChatProjectPeople(projectId: string): Promise<string[]>;
  listOwnedChatProjects(
    owner: string,
    options: OwnedChatProjectsOptions,
  ): Promise<{ projects: OwnedChatProject[]; total: number }>;
  /** How many projects of the owner anybody else has access to. */
  countOwnedSharedChatProjects(owner: string): Promise<number>;
}

/** A duplicate-key error on the per-user slot index, which a concurrent capped write caused. */
function isSlotConflict(error: unknown): boolean {
  const err = error as { code?: number; keyPattern?: Record<string, unknown> } | null;
  return err?.code === DUPLICATE_KEY && err.keyPattern != null && 'slot' in err.keyPattern;
}

/**
 * Runs `write` with a free slot of the user, or answers `null` when they own `cap` projects.
 * Every project counts, including ones from before the cap was set, which hold no slot; the slot
 * index is what keeps two writes at once from sharing the last place. Each collision moves to a
 * distinct slot, so cap + 1 attempts suffice.
 */
export async function withProjectSlot<T>(
  ChatProject: Model<IChatProjectDocument>,
  user: string,
  cap: number,
  write: (slot: number) => Promise<T>,
): Promise<{ value: T } | null> {
  for (let attempt = 0; attempt <= cap; attempt++) {
    /* Reading `cap` rows is enough: below the cap that is every project, and at the cap it is
     * already enough to refuse, however many projects predate it. */
    const owned = await ChatProject.find({ user })
      .select('slot')
      .limit(cap)
      .lean<{ slot?: number }[]>();
    if (owned.length >= cap) {
      return null;
    }
    const taken = new Set(owned.map((project) => project.slot));
    let slot = 0;
    while (taken.has(slot)) {
      slot++;
    }
    if (slot >= cap) {
      return null;
    }
    try {
      return { value: await write(slot) };
    } catch (error) {
      if (!isSlotConflict(error)) {
        throw error;
      }
    }
  }
  return null;
}

const isRunning = ({ expiredAt }: Pick<IAclEntry, 'expiredAt'>, now: number): boolean =>
  expiredAt == null || new Date(expiredAt).getTime() > now;

export function createChatProjectOwnerMethods(
  mongoose: typeof import('mongoose'),
): ChatProjectOwnerMethods {
  const ensureSlotIndex = createIndexGate(
    () => mongoose.models.ChatProject as Model<IChatProjectDocument>,
  );

  /** A grant an interrupted hand-over left with the owner is nobody else's. */
  const heldByOthers = (owner: string) => ({
    principalId: { $ne: new mongoose.Types.ObjectId(owner) },
    $nor: [{ expiredAt: { $lte: new Date() } }],
  });

  async function moveChatProject({
    projectId,
    from,
    to,
    maxProjects,
  }: ChatProjectMove): Promise<ChatProjectMoveResult> {
    if (!isValidObjectIdString(projectId)) {
      return { ok: false, error: { code: 'not_found' } };
    }
    const ChatProject = mongoose.models.ChatProject as Model<IChatProjectDocument>;
    const _id = new mongoose.Types.ObjectId(projectId);
    if (maxProjects != null) {
      await ensureSlotIndex();
    }
    for (let attempt = 0; attempt < MOVE_ATTEMPTS; attempt++) {
      const project = await ChatProject.findOne({
        _id,
        user: from,
        deletionStartedAt: { $exists: false },
      })
        .select('user file_ids contributed contextRevision')
        .lean<
          Pick<IChatProject, 'user' | 'file_ids' | 'contributed'> & { contextRevision?: number }
        >();
      if (!project) {
        return { ok: false, error: { code: 'not_found' } };
      }
      /** A file nobody is named for belongs to the owner, so the old owner's are named now. */
      const contributed = projectFileRefs(project).filter(({ user }) => user !== to);
      const { contextRevision } = project;
      const write = async (slot?: number): Promise<boolean> => {
        const { matchedCount } = await ChatProject.updateOne(
          {
            _id,
            user: from,
            deletionStartedAt: { $exists: false },
            /** Moves with every change of the files, which this write must not undo. */
            contextRevision: contextRevision ?? { $exists: false },
          },
          {
            $set: {
              user: to,
              conversationCount: 0,
              lastConversationAt: null,
              lastConversationId: null,
              nextConversationExpiryAt: RECOUNT,
              ...(contributed.length > 0 && { contributed }),
              ...(slot != null && { slot }),
            },
            $unset: {
              ...(contributed.length === 0 && { contributed: '' }),
              /** The old owner's number could be one the new owner already uses. */
              ...(slot == null && { slot: '' }),
            },
          },
        );
        return matchedCount > 0;
      };
      const written =
        maxProjects == null
          ? { value: await write() }
          : await withProjectSlot(ChatProject, to, maxProjects, write);
      if (!written) {
        return { ok: false, error: { code: 'limit' } };
      }
      if (written.value) {
        return { ok: true };
      }
    }
    return { ok: false, error: { code: 'busy' } };
  }

  const namedGrant = ({
    _id,
    principalId,
    updatedAt,
  }: Pick<IAclEntry, 'principalId' | 'updatedAt'> & {
    _id: { toString(): string };
  }): ChatProjectNamedGrant => ({ id: _id.toString(), user: String(principalId), updatedAt });

  async function holdChatProject({
    projectId,
    user,
    role,
    grantedBy,
  }: ChatProjectHold): Promise<ChatProjectNamedGrant> {
    const AclEntry = mongoose.models.AclEntry as Model<IAclEntry>;
    const entry = await AclEntry.create({
      principalType: PrincipalType.USER,
      principalModel: PrincipalModel.USER,
      principalId: new mongoose.Types.ObjectId(user),
      resourceType: ResourceType.PROJECT,
      resourceId: new mongoose.Types.ObjectId(projectId),
      permBits: role.permBits,
      roleId: role._id,
      grantedBy: new mongoose.Types.ObjectId(grantedBy),
    });
    return namedGrant(entry);
  }

  async function getChatProjectNamedGrants(
    projectId: string,
    users: string[],
  ): Promise<ChatProjectNamedGrant[]> {
    const AclEntry = mongoose.models.AclEntry as Model<IAclEntry>;
    const entries = await AclEntry.find({
      resourceType: ResourceType.PROJECT,
      resourceId: new mongoose.Types.ObjectId(projectId),
      principalType: PrincipalType.USER,
      principalId: { $in: users.map((user) => new mongoose.Types.ObjectId(user)) },
    })
      .select('principalId updatedAt')
      .lean<
        Array<Pick<IAclEntry, 'principalId' | 'updatedAt'> & { _id: { toString(): string } }>
      >();
    return entries.map(namedGrant);
  }

  async function dropChatProjectGrants(grants: ChatProjectNamedGrant[]): Promise<void> {
    if (grants.length === 0) {
      return;
    }
    const AclEntry = mongoose.models.AclEntry as Model<IAclEntry>;
    await AclEntry.deleteMany({
      $or: grants.map(({ id, updatedAt }) => ({
        _id: new mongoose.Types.ObjectId(id),
        /** `null` also finds a grant without the field. */
        updatedAt: updatedAt ?? null,
      })),
    });
  }

  async function getChatProjectPeople(projectId: string): Promise<string[]> {
    if (!isValidObjectIdString(projectId)) {
      return [];
    }
    const AclEntry = mongoose.models.AclEntry as Model<IAclEntry>;
    const entries = await AclEntry.find({
      resourceType: ResourceType.PROJECT,
      resourceId: new mongoose.Types.ObjectId(projectId),
      principalType: PrincipalType.USER,
    })
      .select('principalId permBits expiredAt')
      .lean<Pick<IAclEntry, 'principalId' | 'permBits' | 'expiredAt'>[]>();
    const now = Date.now();
    return entries
      .filter((entry) => (entry.permBits & PermissionBits.VIEW) !== 0 && isRunning(entry, now))
      .map(({ principalId }) => String(principalId));
  }

  async function listOwnedChatProjects(
    owner: string,
    { tenantId, limit, offset }: OwnedChatProjectsOptions,
  ): Promise<{ projects: OwnedChatProject[]; total: number }> {
    const ChatProject = mongoose.models.ChatProject as Model<IChatProjectDocument>;
    const AclEntry = mongoose.models.AclEntry as Model<IAclEntry>;
    /** `null` also finds a project without the field. */
    const filter = { user: owner, tenantId: tenantId || null };
    const [rows, total] = await Promise.all([
      ChatProject.find(filter)
        .select('name createdAt')
        .sort({ name: 1, _id: 1 })
        .skip(offset)
        .limit(limit)
        .lean<Array<Pick<IChatProject, 'name' | 'createdAt'> & { _id: { toString(): string } }>>(),
      ChatProject.countDocuments(filter),
    ]);
    if (rows.length === 0) {
      return { projects: [], total };
    }
    const counts = await AclEntry.aggregate<{
      _id: { project: { toString(): string }; type: PrincipalType };
      count: number;
    }>([
      {
        $match: {
          resourceType: ResourceType.PROJECT,
          resourceId: { $in: rows.map(({ _id }) => new mongoose.Types.ObjectId(_id.toString())) },
          ...heldByOthers(owner),
        },
      },
      {
        $group: {
          _id: { project: '$resourceId', type: '$principalType' },
          count: { $sum: 1 },
        },
      },
    ]);
    const people = new Map<string, number>();
    const others = new Map<string, number>();
    for (const { _id, count } of counts) {
      const into = _id.type === PrincipalType.USER ? people : others;
      const id = _id.project.toString();
      into.set(id, (into.get(id) ?? 0) + count);
    }
    return {
      total,
      projects: rows.map(({ _id, name, createdAt }) => {
        const id = _id.toString();
        return { id, name, createdAt, people: people.get(id) ?? 0, others: others.get(id) ?? 0 };
      }),
    };
  }

  async function countOwnedSharedChatProjects(owner: string): Promise<number> {
    if (!isValidObjectIdString(owner)) {
      return 0;
    }
    const ChatProject = mongoose.models.ChatProject as Model<IChatProjectDocument>;
    const AclEntry = mongoose.models.AclEntry as Model<IAclEntry>;
    const owned = await ChatProject.find({ user: owner })
      .select('_id')
      .lean<Array<{ _id: { toString(): string } }>>();
    if (owned.length === 0) {
      return 0;
    }
    const shared = await AclEntry.distinct('resourceId', {
      resourceType: ResourceType.PROJECT,
      resourceId: { $in: owned.map(({ _id }) => new mongoose.Types.ObjectId(_id.toString())) },
      ...heldByOthers(owner),
    });
    return shared.length;
  }

  return {
    moveChatProject,
    holdChatProject,
    getChatProjectNamedGrants,
    dropChatProjectGrants,
    getChatProjectPeople,
    listOwnedChatProjects,
    countOwnedSharedChatProjects,
  };
}

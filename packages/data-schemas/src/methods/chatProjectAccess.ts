import {
  ResourceType,
  PrincipalType,
  PermissionBits,
  MAX_SHARED_CHAT_PROJECTS,
} from 'librechat-data-provider';
import type { ClientSession, Model, QueryFilter } from 'mongoose';
import type { IAclEntry, IChatProject, IChatProjectDocument, IUser } from '~/types';
import type { UserGroupMethods } from './userGroup';
import type { AclEntryMethods } from './aclEntry';
import { omitInternalProjectStats, reconcileChatProjectStats } from './chatProjectStats';
import { OWNER_ACL_PERMISSION_BITS, createAclEntryMethods } from './aclEntry';
import { isValidObjectIdString } from '~/utils/objectId';
import { runAsSystem } from '~/config/tenantContext';
import { createUserGroupMethods } from './userGroup';
import { escapeRegExp } from '~/utils/string';

/** Who asks. An omitted `role` or `idOnTheSource` is read from the user when a grant is needed. */
export interface ChatProjectViewer {
  id: string;
  role?: string | null;
  tenantId?: string | null;
  idOnTheSource?: string | null;
}

export interface ChatProjectGrant {
  project: IChatProject;
  owner: boolean;
  /** `PermissionBits` the viewer holds on the project; `0` when it was never shared with them. */
  permissions: number;
}

export interface FilingOptions {
  /** Requires the project to be in this tenant, also for its owner. */
  tenantId?: string | null;
  /** A project whose access was already decided for this request; only its existence is read. */
  opened?: string;
  session?: ClientSession;
}

/** A project of somebody else in a list: nothing of its content, and nothing of its owner's chats. */
export type SharedChatProject = Pick<
  IChatProject,
  '_id' | 'name' | 'description' | 'user' | 'createdAt'
>;

export interface SharedProjectsOptions {
  search?: string;
  /** `projects.maxSharedProjects`. */
  limit?: number;
}

export interface SharedChatProjects {
  projects: SharedChatProject[];
  /** The limit left some out. */
  hasMore: boolean;
}

export interface ChatProjectAccessMethods {
  /**
   * A project of the viewer's tenant with what the viewer may do on it, or `null` when there is
   * none. The project comes back even with no permissions, so callers decide with
   * `checkProjectAccess` (`packages/api`) and never hand it on as it is. The owner needs no grant,
   * and no grant gives anybody else more than viewing and editing. A failed read throws.
   */
  getChatProjectGrant(
    viewer: ChatProjectViewer,
    projectId: string,
  ): Promise<ChatProjectGrant | null>;
  /**
   * Which of these projects the user may put their own chats in: the ones they own and the ones
   * shared with them. One read for a user's own projects; a failed read throws.
   */
  filterFilingProjects(
    userId: string,
    projectIds: string[],
    options?: FilingOptions,
  ): Promise<Set<string>>;
  /**
   * Which of these projects the user has lost for good: the ones that are gone, and the ones of
   * the user's own tenant that nobody shares with them. A project of another tenant is never lost,
   * because that says more about the request than about the project. A failed read throws.
   */
  findLostProjects(userId: string, projectIds: string[]): Promise<string[]>;
  /** Whether the user would still see the project without a grant of their own: through a group,
   *  their role or everyone. */
  isChatProjectSharedAround(viewer: ChatProjectViewer, projectId: string): Promise<boolean>;
  /** The projects others share with the viewer, by name; at most `limit`, a search finds the rest. */
  listSharedChatProjects(
    viewer: ChatProjectViewer,
    options?: SharedProjectsOptions,
  ): Promise<SharedChatProjects>;
  /** How many people, groups and roles a project is shared with, everyone counting as one. A grant
   *  of `owner`, which an interrupted hand-over can leave behind, is not counted. */
  countChatProjectShares(projectId: string, owner?: string): Promise<number>;
}

export interface ChatProjectAccessDeps {
  getUserPrincipals: UserGroupMethods['getUserPrincipals'];
  getEffectivePermissionsForResources: AclEntryMethods['getEffectivePermissionsForResources'];
  findAccessibleResources: AclEntryMethods['findAccessibleResources'];
}

/** The most a grant can give: sharing and deleting a project stay with its owner. */
const GRANTABLE = PermissionBits.VIEW | PermissionBits.EDIT;

/** An empty tenant id is no tenant. */
const isSameTenant = (a: string | null | undefined, b: string | null | undefined): boolean =>
  (a || null) === (b || null);

export function createChatProjectAccessMethods(
  mongoose: typeof import('mongoose'),
  deps?: ChatProjectAccessDeps,
): ChatProjectAccessMethods {
  const getUserPrincipals =
    deps?.getUserPrincipals ?? createUserGroupMethods(mongoose).getUserPrincipals;
  const getEffectivePermissionsForResources =
    deps?.getEffectivePermissionsForResources ??
    createAclEntryMethods(mongoose).getEffectivePermissionsForResources;
  const findAccessibleResources =
    deps?.findAccessibleResources ?? createAclEntryMethods(mongoose).findAccessibleResources;

  async function readGrants(
    viewer: ChatProjectViewer,
    projectIds: string[],
  ): Promise<Map<string, number>> {
    /** Grants name users by ObjectId, so an id of another shape can hold none. */
    if (!mongoose.isObjectIdOrHexString(viewer.id)) {
      return new Map();
    }
    const principals = await getUserPrincipals({
      userId: viewer.id,
      role: viewer.role,
      idOnTheSource: viewer.idOnTheSource,
    });
    return getEffectivePermissionsForResources(principals, ResourceType.PROJECT, projectIds);
  }

  /** The projects among `projectIds` that a stored user holds a grant to open. */
  async function keepGranted(
    id: string,
    { role, idOnTheSource }: Pick<IUser, 'role' | 'idOnTheSource'>,
    projectIds: string[],
  ): Promise<string[]> {
    if (projectIds.length === 0) {
      return [];
    }
    const viewer = { id, role: role ?? null, idOnTheSource: idOnTheSource ?? null };
    const grants = await readGrants(viewer, projectIds);
    return projectIds.filter(
      (projectId) => ((grants.get(projectId) ?? 0) & PermissionBits.VIEW) === PermissionBits.VIEW,
    );
  }

  async function getChatProjectGrant(
    viewer: ChatProjectViewer,
    projectId: string,
  ): Promise<ChatProjectGrant | null> {
    if (!viewer.id || !isValidObjectIdString(projectId)) {
      return null;
    }
    const ChatProject = mongoose.models.ChatProject as Model<IChatProjectDocument>;
    const project = await ChatProject.findOne({
      _id: new mongoose.Types.ObjectId(projectId),
    })
      .select('+nextConversationExpiryAt')
      .lean<IChatProject>();
    if (!project || !isSameTenant(project.tenantId, viewer.tenantId)) {
      return null;
    }
    if (project.user === viewer.id) {
      const reconciled = await reconcileChatProjectStats(mongoose, viewer.id, project);
      if (!reconciled) {
        return null;
      }
      return { project: reconciled, owner: true, permissions: OWNER_ACL_PERMISSION_BITS };
    }
    const id = projectId.toLowerCase();
    const grants = await readGrants(viewer, [id]);
    return {
      project: omitInternalProjectStats(project),
      owner: false,
      permissions: (grants.get(id) ?? 0) & GRANTABLE,
    };
  }

  async function filterFilingProjects(
    userId: string,
    projectIds: string[],
    { tenantId, opened, session }: FilingOptions = {},
  ): Promise<Set<string>> {
    const valid = projectIds.filter(isValidObjectIdString);
    if (!userId || valid.length === 0) {
      return new Set();
    }
    const ChatProject = mongoose.models.ChatProject as Model<IChatProjectDocument>;
    const projects = await ChatProject.find({
      _id: { $in: valid.map((id) => new mongoose.Types.ObjectId(id)) },
    })
      .select('_id user tenantId')
      .session(session ?? null)
      .lean<Array<Pick<IChatProject, 'user' | 'tenantId'> & { _id: { toString(): string } }>>();

    const allowed = new Set<string>();
    const others = new Map<string, string | undefined>();
    for (const project of projects) {
      const id = project._id.toString();
      if (tenantId !== undefined && !isSameTenant(project.tenantId, tenantId)) {
        continue;
      }
      if (project.user === userId || id === opened?.toLowerCase()) {
        allowed.add(id);
      } else {
        others.set(id, project.tenantId);
      }
    }

    if (others.size > 0 && mongoose.isObjectIdOrHexString(userId)) {
      const User = mongoose.models.User as Model<IUser>;
      const user = await User.findById(userId)
        .select('role idOnTheSource tenantId')
        .lean<Pick<IUser, 'role' | 'idOnTheSource' | 'tenantId'>>();
      const ids = user
        ? [...others].filter(([, tenant]) => isSameTenant(tenant, user.tenantId)).map(([id]) => id)
        : [];
      for (const id of user ? await keepGranted(userId, user, ids) : []) {
        allowed.add(id);
      }
    }
    return new Set(valid.filter((id) => allowed.has(id.toLowerCase())));
  }

  async function findLostProjects(userId: string, projectIds: string[]): Promise<string[]> {
    if (projectIds.length === 0 || !mongoose.isObjectIdOrHexString(userId)) {
      return [];
    }
    const User = mongoose.models.User as Model<IUser>;
    const ChatProject = mongoose.models.ChatProject as Model<IChatProjectDocument>;
    const ids = projectIds.filter(isValidObjectIdString);
    const [user, projects] = await Promise.all([
      /** Inside the tenant filter: a request of another tenant finds no user, and loses nothing. */
      User.findById(userId)
        .select('role idOnTheSource tenantId')
        .lean<Pick<IUser, 'role' | 'idOnTheSource' | 'tenantId'>>(),
      /** Outside it, where a project of another tenant would look like one that is gone. */
      runAsSystem(async () =>
        ChatProject.find({ _id: { $in: ids.map((id) => new mongoose.Types.ObjectId(id)) } })
          .select('_id user tenantId')
          .lean<Array<Pick<IChatProject, 'user' | 'tenantId'> & { _id: { toString(): string } }>>(),
      ),
    ]);
    if (!user) {
      return [];
    }
    const kept = new Set<string>();
    const unsettled: string[] = [];
    for (const project of projects) {
      const id = project._id.toString();
      if (project.user === userId || !isSameTenant(project.tenantId, user.tenantId)) {
        kept.add(id);
      } else {
        unsettled.push(id);
      }
    }
    for (const id of await keepGranted(userId, user, unsettled)) {
      kept.add(id);
    }
    return projectIds.filter((id) => !kept.has(id.toLowerCase()));
  }

  async function isChatProjectSharedAround(
    viewer: ChatProjectViewer,
    projectId: string,
  ): Promise<boolean> {
    if (!mongoose.isObjectIdOrHexString(viewer.id) || !isValidObjectIdString(projectId)) {
      return false;
    }
    const principals = await getUserPrincipals({
      userId: viewer.id,
      role: viewer.role,
      idOnTheSource: viewer.idOnTheSource,
    });
    const id = projectId.toLowerCase();
    const grants = await getEffectivePermissionsForResources(
      principals.filter(({ principalType }) => principalType !== PrincipalType.USER),
      ResourceType.PROJECT,
      [id],
    );
    return ((grants.get(id) ?? 0) & PermissionBits.VIEW) !== 0;
  }

  async function listSharedChatProjects(
    viewer: ChatProjectViewer,
    { search, limit = MAX_SHARED_CHAT_PROJECTS }: SharedProjectsOptions = {},
  ): Promise<SharedChatProjects> {
    if (!mongoose.isObjectIdOrHexString(viewer.id)) {
      return { projects: [], hasMore: false };
    }
    const principals = await getUserPrincipals({
      userId: viewer.id,
      role: viewer.role,
      idOnTheSource: viewer.idOnTheSource,
    });
    const ids = await findAccessibleResources(
      principals,
      ResourceType.PROJECT,
      PermissionBits.VIEW,
    );
    if (ids.length === 0) {
      return { projects: [], hasMore: false };
    }
    const term = search?.trim();
    const pattern = term ? { $regex: escapeRegExp(term), $options: 'i' } : undefined;
    const filter: QueryFilter<IChatProjectDocument> = {
      _id: { $in: ids },
      user: { $ne: viewer.id },
      /** `null` also finds a project without the field. */
      tenantId: viewer.tenantId || null,
      ...(pattern && { $or: [{ name: pattern }, { description: pattern }] }),
    };
    const ChatProject = mongoose.models.ChatProject as Model<IChatProjectDocument>;
    const projects = await ChatProject.find(filter)
      .select('name description user createdAt')
      .sort({ name: 1, _id: 1 })
      .limit(limit + 1)
      .lean<SharedChatProject[]>();
    return { projects: projects.slice(0, limit), hasMore: projects.length > limit };
  }

  async function countChatProjectShares(projectId: string, owner?: string): Promise<number> {
    const AclEntry = mongoose.models.AclEntry as Model<IAclEntry>;
    return AclEntry.countDocuments({
      resourceType: ResourceType.PROJECT,
      resourceId: new mongoose.Types.ObjectId(projectId),
      ...(owner &&
        isValidObjectIdString(owner) && {
          principalId: { $ne: new mongoose.Types.ObjectId(owner) },
        }),
      $nor: [{ expiredAt: { $lte: new Date() } }],
    });
  }

  return {
    getChatProjectGrant,
    filterFilingProjects,
    findLostProjects,
    isChatProjectSharedAround,
    listSharedChatProjects,
    countChatProjectShares,
  };
}

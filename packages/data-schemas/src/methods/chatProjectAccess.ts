import { ResourceType, PermissionBits, MAX_SHARED_CHAT_PROJECTS } from 'librechat-data-provider';
import type { ClientSession, Model, QueryFilter } from 'mongoose';
import type { IChatProject, IChatProjectDocument, IUser } from '~/types';
import type { UserGroupMethods } from './userGroup';
import type { AclEntryMethods } from './aclEntry';
import { OWNER_ACL_PERMISSION_BITS, createAclEntryMethods } from './aclEntry';
import { isValidObjectIdString } from '~/utils/objectId';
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
  /** The projects others share with the viewer, by name; at most `limit`, a search finds the rest. */
  listSharedChatProjects(
    viewer: ChatProjectViewer,
    options?: SharedProjectsOptions,
  ): Promise<SharedChatProject[]>;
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
    }).lean<IChatProject>();
    if (!project || !isSameTenant(project.tenantId, viewer.tenantId)) {
      return null;
    }
    if (project.user === viewer.id) {
      return { project, owner: true, permissions: OWNER_ACL_PERMISSION_BITS };
    }
    const id = projectId.toLowerCase();
    const grants = await readGrants(viewer, [id]);
    return { project, owner: false, permissions: (grants.get(id) ?? 0) & GRANTABLE };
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
      if (user && ids.length > 0) {
        const grants = await readGrants(
          { id: userId, role: user.role ?? null, idOnTheSource: user.idOnTheSource ?? null },
          ids,
        );
        for (const id of ids) {
          if (((grants.get(id) ?? 0) & PermissionBits.VIEW) === PermissionBits.VIEW) {
            allowed.add(id);
          }
        }
      }
    }
    return new Set(valid.filter((id) => allowed.has(id.toLowerCase())));
  }

  async function listSharedChatProjects(
    viewer: ChatProjectViewer,
    { search, limit = MAX_SHARED_CHAT_PROJECTS }: SharedProjectsOptions = {},
  ): Promise<SharedChatProject[]> {
    if (!mongoose.isObjectIdOrHexString(viewer.id)) {
      return [];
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
      return [];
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
    return ChatProject.find(filter)
      .select('name description user createdAt')
      .sort({ name: 1, _id: 1 })
      .limit(limit)
      .lean<SharedChatProject[]>();
  }

  return { getChatProjectGrant, filterFilingProjects, listSharedChatProjects };
}

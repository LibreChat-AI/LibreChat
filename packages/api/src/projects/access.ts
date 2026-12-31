import { logger, SystemCapabilities } from '@librechat/data-schemas';
import { Permissions, PermissionBits, hasProjectsPermission } from 'librechat-data-provider';
import type { NextFunction, Request as ServerRequest, Response as ServerResponse } from 'express';
import type { IChatProject, ChatProjectViewer, ChatProjectGrant } from '@librechat/data-schemas';
import type { ProjectsAction } from 'librechat-data-provider';
import type { HasCapabilityFn } from '~/middleware/capabilities';
import type { ChatProjectTenantSource } from './context';
import { getSafeErrorMetadata } from '~/utils/errors';
import { getChatProjectTenantId } from './context';

export type ProjectsPermission = ProjectsAction;

export interface ProjectsUser {
  id?: string;
  role?: string | null;
}

/** The part of a stored role this check reads. */
export interface ProjectsRole {
  permissions?: Parameters<typeof hasProjectsPermission>[0];
}

export interface ProjectsAccessDeps {
  getRoleByName: (roleName: string) => Promise<ProjectsRole | null>;
}

/**
 * Whether `user`'s role allows a Chat Projects action. A user with no role, or whose role no longer
 * exists, holds none; a role that predates the `PROJECTS` permission type holds its defaults (see
 * `hasProjectsPermission`).
 * A failed role read throws, so an outage is never mistaken for a refusal or a grant.
 */
export async function canUseProjects(
  user: ProjectsUser | null | undefined,
  permission: ProjectsPermission,
  { getRoleByName }: ProjectsAccessDeps,
): Promise<boolean> {
  if (!user?.role) {
    return false;
  }
  const role = await getRoleByName(user.role);
  if (role == null) {
    return false;
  }
  return hasProjectsPermission(role.permissions, permission);
}

/** Middleware refusing a Chat Projects route with 403 unless the role allows `permission`. */
export function requireProjectsPermission(
  permission: ProjectsPermission,
  deps: ProjectsAccessDeps,
): (req: ServerRequest, res: ServerResponse, next: NextFunction) => Promise<unknown> {
  return async (req, res, next) => {
    const user = req.user as ProjectsUser | undefined;
    try {
      if (await canUseProjects(user, permission, deps)) {
        return next();
      }
      logger.warn(
        `[PROJECTS] Forbidden: "${req.method} ${req.baseUrl}${req.route?.path ?? ''}" for user ${user?.id}: ${permission}`,
      );
      return res.status(403).json({ message: 'Forbidden: Insufficient permissions' });
    } catch (error) {
      logger.error('[PROJECTS] Permission check failed', getSafeErrorMetadata(error));
      return res.status(500).json({ message: 'Server error' });
    }
  };
}

/**
 * The `canUseProjects` dependency of a turn's project resolution, bound to its requester and
 * memoized so a turn reads the role at most once however many resolutions it runs.
 */
export function projectsAccessFor(
  user: ProjectsUser | null | undefined,
  deps: ProjectsAccessDeps,
): () => Promise<boolean> {
  let allowed: Promise<boolean> | undefined;
  return () => {
    allowed ??= canUseProjects(user, Permissions.USE, deps).catch((error: unknown) => {
      allowed = undefined;
      throw error;
    });
    return allowed;
  };
}

export type ProjectOperation = 'metadata' | 'content' | 'edit' | 'share' | 'handover' | 'delete';

interface ProjectRule {
  bit: PermissionBits;
  /** Also open to holders of MANAGE_PROJECTS, who have no grant on the project. */
  managed: boolean;
}

/**
 * What each operation on a project takes. Management reaches the record and its life cycle and
 * never the content or the members, so whoever manages projects cannot let themselves into one.
 */
const projectRules: Record<ProjectOperation, ProjectRule> = {
  metadata: { bit: PermissionBits.VIEW, managed: true },
  content: { bit: PermissionBits.VIEW, managed: false },
  edit: { bit: PermissionBits.EDIT, managed: false },
  share: { bit: PermissionBits.SHARE, managed: false },
  handover: { bit: PermissionBits.SHARE, managed: true },
  delete: { bit: PermissionBits.DELETE, managed: true },
};

/** A project as its caller may see it: the chat statistics describe the owner's own chats. */
export type AccessibleProject = Omit<IChatProject, 'conversationCount'> &
  Partial<Pick<IChatProject, 'conversationCount'>>;

export type ProjectAccess =
  | { ok: true; project: AccessibleProject; owner: boolean; permissions: number }
  /** `not_found` keeps the project's existence from a caller who may not see it. */
  | { ok: false; error: { code: 'not_found' | 'forbidden' } };

export interface ProjectGrantDeps {
  getChatProjectGrant: (
    viewer: ChatProjectViewer,
    projectId: string,
  ) => Promise<ChatProjectGrant | null>;
}

export interface ProjectAccessDeps extends ProjectGrantDeps {
  /** Omitted where no managed operation is offered: management then opens nothing. */
  hasCapability?: HasCapabilityFn;
}

/** What anyone but the owner gets: no count, time or id of the owner's chats. A chat of the owner
 *  also moves `updatedAt`. */
export function withoutOwnerActivity({
  conversationCount: _count,
  lastConversationAt: _at,
  lastConversationId: _id,
  nextConversationExpiryAt: _nextExpiry,
  updatedAt: _updated,
  slot: _slot,
  ...project
}: IChatProject): AccessibleProject {
  return project;
}

/** What managing a project shows of it: whose it is and what it is called. */
function toRecord(project: IChatProject): AccessibleProject {
  const { _id, name, user, tenantId, createdAt, updatedAt } = project;
  return { _id, name, user, tenantId, createdAt, updatedAt };
}

/**
 * The one access rule for chat projects. The generic resource check is unsuitable here: it lets a
 * capability holder through for every operation and reveals that a project exists. A failed lookup
 * throws, because it must not look like a missing project or a missing grant.
 */
export async function checkProjectAccess(
  user: ChatProjectViewer,
  projectId: string,
  operation: ProjectOperation,
  { getChatProjectGrant, hasCapability }: ProjectAccessDeps,
): Promise<ProjectAccess> {
  const { bit, managed } = projectRules[operation];
  const grant = await getChatProjectGrant(user, projectId);
  if (grant == null) {
    return { ok: false, error: { code: 'not_found' } };
  }
  const { project, owner, permissions } = grant;
  if ((permissions & bit) === bit) {
    return {
      ok: true,
      project: owner ? project : withoutOwnerActivity(project),
      owner,
      permissions,
    };
  }
  const visible = (permissions & PermissionBits.VIEW) === PermissionBits.VIEW;
  if (
    managed &&
    hasCapability != null &&
    (await hasCapability(
      {
        id: user.id,
        role: user.role ?? '',
        tenantId: user.tenantId ?? undefined,
        idOnTheSource: user.idOnTheSource,
      },
      SystemCapabilities.MANAGE_PROJECTS,
    ))
  ) {
    return { ok: true, project: toRecord(project), owner, permissions };
  }
  return { ok: false, error: { code: visible ? 'forbidden' : 'not_found' } };
}

/** Whether the user may open the project now, and so run and file their own chats in it. */
export async function canOpenProject(
  user: ChatProjectViewer,
  projectId: string,
  deps: ProjectGrantDeps,
): Promise<boolean> {
  return (await checkProjectAccess(user, projectId, 'content', deps)).ok;
}

/**
 * The `getChatProject` dependency of a project resolution, bound to the user it runs for. It
 * answers `null` for a project that user may not open, and refuses to read for anybody else.
 */
export function projectReaderFor(
  user: ChatProjectViewer,
  deps: ProjectGrantDeps,
): (userId: string, projectId: string) => Promise<AccessibleProject | null> {
  return async (userId, projectId) => {
    if (userId !== user.id) {
      throw new Error('Project reader used for another user');
    }
    const access = await checkProjectAccess(user, projectId, 'content', deps);
    return access.ok ? access.project : null;
  };
}

/** `projectReaderFor` for a chat request, in the tenant the request resolves its project in. */
export function requestProjectReader(
  req: ChatProjectTenantSource & { user: ChatProjectViewer },
  deps: ProjectGrantDeps,
): (userId: string, projectId: string) => Promise<AccessibleProject | null> {
  const { id, role, idOnTheSource } = req.user;
  return projectReaderFor({ id, role, idOnTheSource, tenantId: getChatProjectTenantId(req) }, deps);
}

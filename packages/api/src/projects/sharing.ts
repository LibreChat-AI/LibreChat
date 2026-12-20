import { logger, isValidObjectIdString } from '@librechat/data-schemas';
import { Permissions, ResourceType, AccessRoleIds, PrincipalType } from 'librechat-data-provider';
import type { ChatProjectViewer, ChatProjectMethods, IUser } from '@librechat/data-schemas';
import type { Request, RequestHandler, Response } from 'express';
import type { TPrincipal } from 'librechat-data-provider';
import type { ProjectGrantDeps, ProjectsAccessDeps } from './access';
import { canUseProjects, checkProjectAccess } from './access';
import { getSafeErrorMetadata } from '~/utils/errors';
import { mapWithConcurrency } from '~/utils/promise';
import { grantsAccess } from '~/middleware/share';

type Member = Pick<TPrincipal, 'type'> &
  Partial<Pick<TPrincipal, 'accessRoleId'>> & { id?: string | null };

interface SharedResource {
  resourceType: string;
  resourceId: string;
}

export interface ProjectSharingDeps
  extends ProjectGrantDeps,
    ProjectsAccessDeps,
    Pick<ChatProjectMethods, 'getChatProjectUsers' | 'releaseChatProject'> {
  filterFilingProjects: (userId: string, projectIds: string[]) => Promise<Set<string>>;
  getUserById: (
    userId: string,
    fields: string,
  ) => Promise<Pick<IUser, 'name' | 'username' | 'email' | 'avatar' | 'idOnTheSource'> | null>;
}

export interface ProjectSharing {
  /** The check the permission routes run for a project in place of the generic one. */
  guard: RequestHandler;
  /** Puts the owner, who holds no grant, first among the people a project is shared with. */
  withOwner(
    resource: SharedResource & { viewer?: ChatProjectViewer },
    members: TPrincipal[],
  ): Promise<TPrincipal[]>;
  /** What the viewer may do: by the project's own rule, or by `granted` for any other resource. */
  permissions(
    resource: SharedResource & { viewer?: ChatProjectViewer },
    granted: () => Promise<number>,
  ): Promise<number>;
  /** Moves the chats of everybody who lost the project with these grants out of it. */
  withdraw(resource: SharedResource & { revoked: readonly Member[] }): Promise<void>;
}

/** Roles a project can be shared with; its owner is the project's own `user`, never a grant. */
const GRANTED_ROLES: ReadonlySet<string | undefined> = new Set([
  AccessRoleIds.PROJECT_VIEWER,
  AccessRoleIds.PROJECT_EDITOR,
]);

/**
 * People checked at a time when a group, a role or everyone loses a project. It only keeps one
 * request from filling the database pool, so it is not a setting.
 */
const WITHDRAW_CONCURRENCY = 5;

const isProject = ({ resourceType }: { resourceType: string }): boolean =>
  resourceType === ResourceType.PROJECT;

const toViewer = (user: Partial<ChatProjectViewer> | undefined): ChatProjectViewer => ({
  id: user?.id ?? '',
  role: user?.role,
  tenantId: user?.tenantId,
  idOnTheSource: user?.idOnTheSource,
});

const listOf = (value: Member[] | undefined): Member[] => (Array.isArray(value) ? value : []);

interface Refusal {
  code: 'PROJECT_OWNER_FIXED' | 'PROJECT_ROLE_INVALID' | 'PROJECT_PUBLIC_VIEW_ONLY';
  message: string;
}

/** Why a change to a project's members is refused, whatever the owner's role allows. */
function refusalOf(body: Request['body'], owner: string): Refusal | null {
  const updated = listOf(body?.updated);
  const isOwner = ({ type, id }: Member) =>
    type === PrincipalType.USER && String(id ?? '').toLowerCase() === owner.toLowerCase();
  if ([...updated, ...listOf(body?.removed)].some((member) => member != null && isOwner(member))) {
    return { code: 'PROJECT_OWNER_FIXED', message: 'The project owner cannot be changed here' };
  }
  const everyone = updated.filter((member) => member?.type === PrincipalType.PUBLIC);
  const roles = updated.map((member) => member?.accessRoleId);
  const publicRoles = everyone.map((member) => member.accessRoleId);
  if (body?.public) {
    roles.push(body.publicAccessRoleId);
    publicRoles.push(body.publicAccessRoleId);
  }
  if (roles.some((role) => !GRANTED_ROLES.has(role))) {
    return { code: 'PROJECT_ROLE_INVALID', message: 'Members can be viewers or editors' };
  }
  /** An editor writes instructions for everybody's chats, so not everybody can be one. */
  if (publicRoles.some((role) => role !== AccessRoleIds.PROJECT_VIEWER)) {
    return { code: 'PROJECT_PUBLIC_VIEW_ONLY', message: 'Everyone can only be a viewer' };
  }
  return null;
}

/** Project rules for the generic permission routes: who may share one, with whom, and what follows. */
export function createProjectSharing(deps: ProjectSharingDeps): ProjectSharing {
  async function guard(
    req: Pick<Request, 'method' | 'params' | 'body'> & { user?: Partial<ChatProjectViewer> },
    res: Response,
    next: () => void,
  ): Promise<void> {
    const projectId = req.params.resourceId;
    const viewer = toViewer(req.user);
    /** An owner can always take access back, also after their role lost projects. */
    const revokes = req.method !== 'GET' && !grantsAccess(req.body);
    try {
      if (!revokes && !(await canUseProjects(viewer, Permissions.USE, deps))) {
        res.status(403).json({ error: 'Forbidden', message: 'Insufficient permissions' });
        return;
      }
      const access = isValidObjectIdString(projectId)
        ? await checkProjectAccess(viewer, projectId, 'share', deps)
        : null;
      if (!access?.ok) {
        const forbidden = access?.error.code === 'forbidden';
        res.status(forbidden ? 403 : 404).json({
          error: forbidden ? 'Forbidden' : 'Not Found',
          message: forbidden ? 'Only the owner shares a project' : 'Project not found',
        });
        return;
      }
      const refusal = req.method === 'GET' ? null : refusalOf(req.body, access.project.user);
      if (refusal) {
        res.status(400).json({ error: 'Bad Request', ...refusal });
        return;
      }
    } catch (error) {
      logger.error('[projects] Sharing check failed', getSafeErrorMetadata(error));
      res.status(500).json({ error: 'Internal Server Error', message: 'Failed to check access' });
      return;
    }
    next();
  }

  async function withOwner(
    resource: SharedResource & { viewer?: ChatProjectViewer },
    members: TPrincipal[],
  ): Promise<TPrincipal[]> {
    if (!isProject(resource)) {
      return members;
    }
    const access = await checkProjectAccess(
      toViewer(resource.viewer),
      resource.resourceId,
      'share',
      deps,
    );
    if (!access.ok) {
      return members;
    }
    const id = access.project.user;
    const owner = await deps.getUserById(id, 'name username email avatar idOnTheSource');
    return [
      {
        type: PrincipalType.USER,
        id,
        name: owner?.name || owner?.username,
        email: owner?.email,
        avatar: owner?.avatar,
        source: 'local',
        idOnTheSource: owner?.idOnTheSource || id,
        accessRoleId: AccessRoleIds.PROJECT_OWNER,
      },
      ...members.filter((member) => member.type !== PrincipalType.USER || member.id !== id),
    ];
  }

  async function permissions(
    resource: SharedResource & { viewer?: ChatProjectViewer },
    granted: () => Promise<number>,
  ): Promise<number> {
    if (!isProject(resource)) {
      return granted();
    }
    const viewer = toViewer(resource.viewer);
    const access = await checkProjectAccess(viewer, resource.resourceId, 'content', deps);
    return access.ok ? access.permissions : 0;
  }

  /** Losing one grant is not losing access: the person may hold another, or be the owner. */
  async function release(userId: string, projectId: string): Promise<void> {
    const open = await deps.filterFilingProjects(userId, [projectId]);
    if (!open.has(projectId)) {
      await deps.releaseChatProject(userId, projectId);
    }
  }

  async function withdraw({
    resourceType,
    resourceId,
    revoked,
  }: SharedResource & { revoked: readonly Member[] }): Promise<void> {
    if (!isProject({ resourceType }) || revoked.length === 0) {
      return;
    }
    const projectId = resourceId.toLowerCase();
    const releaseAll = (users: string[]) =>
      mapWithConcurrency(users, WITHDRAW_CONCURRENCY, (user) => release(user, projectId));
    /** The grants are already gone and nobody can open the project, so this never fails the request. */
    const warn = (error: unknown) =>
      logger.warn(
        '[projects] Chats of former members stay in a project',
        getSafeErrorMetadata(error),
      );
    const people = revoked.flatMap(({ type, id }) =>
      type === PrincipalType.USER && id ? [String(id)] : [],
    );
    if (people.length === revoked.length) {
      await releaseAll(people).catch(warn);
      return;
    }
    /** A group, a role or everyone can be many people, so the answer does not wait for them. */
    void deps.getChatProjectUsers(projectId).then(releaseAll).catch(warn);
  }

  return { guard, withOwner, permissions, withdraw };
}

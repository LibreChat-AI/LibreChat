import { logger, isValidObjectIdString } from '@librechat/data-schemas';
import { Permissions, ResourceType, AccessRoleIds, PrincipalType } from 'librechat-data-provider';
import type {
  IUser,
  AppConfig,
  ChatProjectMethods,
  ChatProjectOwnerMethods,
} from '@librechat/data-schemas';
import type { HandOverErrorCode, TOwnedProjectListResponse } from 'librechat-data-provider';
import type { Request, Response } from 'express';
import type { AdminAuditEvent, RecordAuditEntry } from '~/admin/audit';
import type { ProjectAccessDeps, ProjectsAccessDeps } from './access';
import type { ServerRequest } from '~/types/http';
import { createAdminAuditEmitter, isAuditFailClosed } from '~/admin/audit';
import { canUseProjects, checkProjectAccess } from './access';
import { getSafeErrorMetadata } from '~/utils/errors';
import { parsePagination } from '~/admin/pagination';

export interface ProjectHandOverDeps
  extends ProjectAccessDeps,
    ProjectsAccessDeps,
    ChatProjectOwnerMethods,
    Pick<ChatProjectMethods, 'releaseLostChats'> {
  recordAuditEntry?: RecordAuditEntry;
  /** Display names by user id; somebody who is gone is left out. */
  getUserNames: (ids: string[]) => Promise<Map<string, string>>;
  getUserById: (
    userId: string,
    fields: string,
  ) => Promise<Pick<IUser, 'role' | 'tenantId' | 'agentTriggerDeletionStartedAt'> | null>;
  /** The configuration as it holds for the new owner, whose limit counts. */
  getAppConfig: (options: {
    userId: string;
    role?: string;
    tenantId?: string;
  }) => Promise<{ projects?: Partial<NonNullable<AppConfig['projects']>> } | undefined>;
  grantPermission: (grant: {
    principalType: PrincipalType;
    principalId: string;
    resourceType: ResourceType;
    resourceId: string;
    accessRoleId: AccessRoleIds;
    grantedBy: string;
  }) => Promise<unknown>;
  revokePermission: (grant: {
    principalType: PrincipalType;
    principalId: string;
    resourceType: ResourceType;
    resourceId: string;
  }) => Promise<number>;
}

type HandOverRequest = Request & ServerRequest;
type Handler = (req: HandOverRequest, res: Response) => Promise<Response>;

export interface ProjectHandOverHandlers {
  /** The owner hands their own project to a member. */
  handOver: Handler;
  /** Whoever manages projects does it for the owner, who stays as an editor. */
  handOverManaged: Handler;
  listOwned: Handler;
  listPeople: Handler;
  /** How many of the caller's own projects others would lose with them. */
  countShared: Handler;
}

/** The mark is set before anything of an account is deleted, so whoever has it is on their way out. */
const ACCOUNT_FIELDS = 'role tenantId +agentTriggerDeletionStartedAt';

const REFUSALS: Record<HandOverErrorCode, { status: number; message: string }> = {
  not_found: { status: 404, message: 'Project not found' },
  forbidden: { status: 403, message: 'Only the owner hands a project over' },
  not_member: { status: 400, message: 'The new owner has to be a member of the project' },
  self: { status: 400, message: 'A project cannot be handed to yourself' },
  no_projects: { status: 409, message: 'The new owner may not use projects' },
  limit: { status: 409, message: 'The new owner has reached the project limit' },
  busy: { status: 409, message: 'The project was changed at the same time' },
};

const refuse = (res: Response, code: HandOverErrorCode): Response =>
  res.status(REFUSALS[code].status).json({ code, error: REFUSALS[code].message });

const textOf = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : undefined;

/** Ids only: a project's name can say as much as its content. */
const handOverOf = (
  { projectId, from, to }: { projectId: string; from: string; to: string },
  outcome: 'pending' | 'success' | 'failure',
): AdminAuditEvent => ({
  action: 'project.handed_over',
  outcome,
  severity: 'warning',
  target: { type: ResourceType.PROJECT, id: projectId },
  metadata: { from, to },
});

/**
 * Gives a project another owner. Ownership is the project's own `user`, so one write decides it.
 * What comes before changes nothing while the old owner still owns the project, and what comes
 * after only tidies up, so a run that stops anywhere leaves one owner and no access too many.
 */
export function createProjectHandOver(deps: ProjectHandOverDeps): ProjectHandOverHandlers {
  const { recordAuditEntry } = deps;
  const audit = createAdminAuditEmitter({ recordAuditEntry, logPrefix: '[projects]' });
  const announce = createAdminAuditEmitter({
    recordAuditEntry,
    failClosed: isAuditFailClosed(),
    logPrefix: '[projects]',
  });

  const grantOf = (projectId: string, userId: string) => ({
    principalType: PrincipalType.USER,
    principalId: userId,
    resourceType: ResourceType.PROJECT,
    resourceId: projectId,
  });

  async function tidy(step: string, run: () => Promise<unknown>): Promise<void> {
    try {
      await run();
    } catch (error) {
      logger.warn(`[projects] After a hand-over: ${step}`, getSafeErrorMetadata(error));
    }
  }

  /** The account, unless it is gone or being deleted. */
  async function getAccount(userId: string) {
    const account = await deps.getUserById(userId, ACCOUNT_FIELDS);
    return account?.agentTriggerDeletionStartedAt == null ? account : null;
  }

  /**
   * Whether the new owner still has an account after the write. Deleting one marks it, then deletes
   * its projects, then the account. A project that arrives after the second step would have no owner
   * once the third is done, and this read, coming later still, finds the mark or no account.
   */
  async function hasOwner(to: string): Promise<boolean> {
    try {
      return (await getAccount(to)) != null;
    } catch (error) {
      logger.warn(
        '[projects] New owner not checked after a hand-over',
        getSafeErrorMetadata(error),
      );
      return true;
    }
  }

  /** What keeps `to` from becoming the owner, or the limit that then holds for them. */
  async function checkRecipient(
    projectId: string,
    to: string,
  ): Promise<
    { ok: true; maxProjects?: number } | { ok: false; code: 'not_member' | 'no_projects' }
  > {
    const [people, recipient] = await Promise.all([
      deps.getChatProjectPeople(projectId),
      getAccount(to),
    ]);
    if (!recipient || !people.includes(to)) {
      return { ok: false, code: 'not_member' };
    }
    const { role, tenantId } = recipient;
    if (!(await canUseProjects({ id: to, role }, Permissions.USE, deps))) {
      return { ok: false, code: 'no_projects' };
    }
    const config = await deps.getAppConfig({ userId: to, role, tenantId });
    return { ok: true, maxProjects: config?.projects?.maxProjectsPerUser };
  }

  async function run(
    req: HandOverRequest,
    res: Response,
    { managed }: { managed: boolean },
  ): Promise<Response> {
    const actor = req.user?.id ?? '';
    const requested: unknown = req.body?.userId;
    const leave = !managed && req.body?.leave === true;
    if (typeof requested !== 'string' || !isValidObjectIdString(requested)) {
      return res.status(400).json({ error: 'userId must be the id of a member' });
    }
    if (!isValidObjectIdString(req.params.projectId)) {
      return refuse(res, 'not_found');
    }
    const projectId = req.params.projectId.toLowerCase();
    const to = requested.toLowerCase();

    let record: ((outcome: 'success' | 'failure') => Promise<void>) | undefined;
    try {
      const access = await checkProjectAccess(
        {
          id: actor,
          role: req.user?.role,
          tenantId: req.user?.tenantId,
          idOnTheSource: req.user?.idOnTheSource,
        },
        projectId,
        'handover',
        {
          getChatProjectGrant: deps.getChatProjectGrant,
          ...(managed && { hasCapability: deps.hasCapability }),
        },
      );
      if (!access.ok) {
        return refuse(res, access.error.code);
      }
      const from = access.project.user;
      if (to === from || to === actor) {
        return refuse(res, 'self');
      }
      const recipient = await checkRecipient(projectId, to);
      if (!recipient.ok) {
        return refuse(res, recipient.code);
      }

      const move = { projectId, from, to };
      await announce(req, handOverOf(move, 'pending'));
      record = (outcome) => audit(req, handOverOf(move, outcome));

      /** Before the write: an owner's own grant opens nothing they do not have already, and
       *  somebody who stays must not be locked out if this stops right after it. */
      if (leave) {
        await deps.revokePermission(grantOf(projectId, from));
      } else {
        await deps.grantPermission({
          ...grantOf(projectId, from),
          accessRoleId: AccessRoleIds.PROJECT_EDITOR,
          grantedBy: actor,
        });
      }

      const moved = await deps.moveChatProject({ ...move, maxProjects: recipient.maxProjects });
      if (!moved.ok) {
        await record('failure');
        /** `not_found` means that somebody else moved it: a grant given by them must stay. */
        if (!leave && moved.error.code !== 'not_found') {
          await tidy('the grant of the owner stays', () =>
            deps.revokePermission(grantOf(projectId, from)),
          );
        }
        return refuse(res, moved.error.code);
      }

      if (!(await hasOwner(to))) {
        await record('failure');
        const back = await deps.moveChatProject({ projectId, from: to, to: from });
        if (back.ok) {
          await tidy('the grant of the owner stays', () =>
            deps.revokePermission(grantOf(projectId, from)),
          );
          return refuse(res, 'not_member');
        }
        /** `not_found`: it went with the account before it could be given back. */
        return refuse(res, back.error.code);
      }

      await tidy('the grant of the new owner stays', () =>
        deps.revokePermission(grantOf(projectId, to)),
      );
      if (leave) {
        await tidy('chats of the former owner stay', () =>
          deps.releaseLostChats(from, { projectId }),
        );
      }
      await record('success');
      return res.status(200).json({ projectId, owner: to });
    } catch (error) {
      await record?.('failure');
      logger.error('[projects] Error handing a project over', getSafeErrorMetadata(error));
      return res.status(500).json({ error: 'Error handing the project over' });
    }
  }

  async function listOwned(req: HandOverRequest, res: Response): Promise<Response> {
    const userId = textOf(req.query.userId);
    if (!userId || !isValidObjectIdString(userId)) {
      return res.status(400).json({ error: 'userId must be the id of a user' });
    }
    try {
      const page = parsePagination({
        limit: textOf(req.query.limit),
        offset: textOf(req.query.offset),
      });
      const { projects, total } = await deps.listOwnedChatProjects(userId.toLowerCase(), {
        ...page,
        tenantId: req.user?.tenantId,
      });
      const answer: TOwnedProjectListResponse = {
        projects: projects.map(({ createdAt, ...project }) => ({
          ...project,
          ...(createdAt && { createdAt: new Date(createdAt).toISOString() }),
        })),
        total,
        ...page,
      };
      return res.status(200).json(answer);
    } catch (error) {
      logger.error('[projects] Error listing the projects of a user', getSafeErrorMetadata(error));
      return res.status(500).json({ error: 'Error listing projects' });
    }
  }

  /** Who a project can be handed to: never whoever asks, who manages it and is not to have it. */
  async function listPeople(req: HandOverRequest, res: Response): Promise<Response> {
    const { projectId } = req.params;
    if (!isValidObjectIdString(projectId)) {
      return refuse(res, 'not_found');
    }
    try {
      const access = await checkProjectAccess(
        {
          id: req.user?.id ?? '',
          role: req.user?.role,
          tenantId: req.user?.tenantId,
          idOnTheSource: req.user?.idOnTheSource,
        },
        projectId,
        'handover',
        deps,
      );
      if (!access.ok) {
        return refuse(res, access.error.code);
      }
      const excluded = new Set([access.project.user, req.user?.id]);
      const ids = (await deps.getChatProjectPeople(projectId)).filter((id) => !excluded.has(id));
      const names = await deps.getUserNames(ids);
      return res.status(200).json({
        people: ids
          .flatMap((id) => (names.has(id) ? [{ id, name: names.get(id) ?? '' }] : []))
          .sort((a, b) => a.name.localeCompare(b.name)),
      });
    } catch (error) {
      logger.error('[projects] Error listing the people of a project', getSafeErrorMetadata(error));
      return res.status(500).json({ error: 'Error listing people' });
    }
  }

  async function countShared(req: HandOverRequest, res: Response): Promise<Response> {
    try {
      const count = await deps.countOwnedSharedChatProjects(req.user?.id ?? '');
      return res.status(200).json({ count });
    } catch (error) {
      logger.error('[projects] Error counting shared projects', getSafeErrorMetadata(error));
      return res.status(500).json({ error: 'Error counting shared projects' });
    }
  }

  return {
    countShared,
    handOver: (req, res) => run(req, res, { managed: false }),
    handOverManaged: (req, res) => run(req, res, { managed: true }),
    listOwned,
    listPeople,
  };
}

import { sleep } from '@librechat/agents';
import { logger, isValidObjectIdString } from '@librechat/data-schemas';
import { Permissions, ResourceType, AccessRoleIds, PrincipalType } from 'librechat-data-provider';
import type {
  IUser,
  AppConfig,
  ChatProjectMethods,
  ChatProjectAccessMethods,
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
    Pick<ChatProjectMethods, 'releaseLostChats'>,
    Pick<ChatProjectAccessMethods, 'isChatProjectSharedAround'> {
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

/**
 * How long an owner who stays keeps access if the server stops right after the write. The new owner
 * can share the project with them again until then. It repairs one interrupted request, so it is not
 * a setting.
 */
const HOLD_MS = 24 * 60 * 60 * 1000;

/** Waits before each try of a step without which a project could be left without an owner. */
const RETRY_DELAYS = [0, 100, 500];

async function insist<T>(run: () => Promise<T>): Promise<T> {
  let failure: unknown;
  for (const delay of RETRY_DELAYS) {
    await sleep(delay);
    try {
      return await run();
    } catch (error) {
      failure = error;
    }
  }
  throw failure;
}

/** The mark is set before anything of an account is deleted, so whoever has it is on their way out. */
const ACCOUNT_FIELDS = 'role tenantId +agentTriggerDeletionStartedAt';

const REFUSALS: Record<HandOverErrorCode, { status: number; message: string }> = {
  not_found: { status: 404, message: 'Project not found' },
  forbidden: { status: 403, message: 'Only the owner hands a project over' },
  not_member: { status: 400, message: 'The new owner has to be a member of the project' },
  self: { status: 400, message: 'A project cannot be handed to yourself' },
  no_projects: { status: 409, message: 'The new owner may not use projects' },
  shared_around: { status: 409, message: 'You would still have access without your own grant' },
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
 * Gives a project another owner. Ownership is the project's own `user`, so one write decides it,
 * and only the request that wrote it changes grants for good. Before it, an owner who stays gets
 * access that ends by itself: a request that loses to another, or stops, leaves nothing behind.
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
   * What speaks against the new owner after the write. Deleting an account marks it, then deletes
   * its projects, then the account. A project that arrives after the second step would have no owner
   * once the third is done, and this read, coming later still, finds the mark or no account. Not
   * being able to tell counts as a reason, because nothing looks again later.
   */
  async function checkOwner(to: string): Promise<HandOverErrorCode | undefined> {
    try {
      return (await insist(() => getAccount(to))) ? undefined : 'not_member';
    } catch (error) {
      logger.warn(
        '[projects] New owner not checked after a hand-over',
        getSafeErrorMetadata(error),
      );
      return 'busy';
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
    let drop: (() => Promise<void>) | undefined;
    let moved = false;
    try {
      const viewer = {
        id: actor,
        role: req.user?.role,
        tenantId: req.user?.tenantId,
        idOnTheSource: req.user?.idOnTheSource,
      };
      const access = await checkProjectAccess(viewer, projectId, 'handover', {
        getChatProjectGrant: deps.getChatProjectGrant,
        ...(managed && { hasCapability: deps.hasCapability }),
      });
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
      if (leave && (await deps.isChatProjectSharedAround(viewer, projectId))) {
        return refuse(res, 'shared_around');
      }

      const move = { projectId, from, to };
      await announce(req, handOverOf(move, 'pending'));
      record = (outcome) => audit(req, handOverOf(move, outcome));

      const hold = { projectId, user: from, until: new Date(Date.now() + HOLD_MS) };
      drop = async () => {
        if (!leave) {
          await tidy('the hold of the owner stays', () => deps.dropChatProjectHold(hold));
        }
      };
      if (!leave) {
        await deps.holdChatProject(hold);
      }

      const written = await deps.moveChatProject({ ...move, maxProjects: recipient.maxProjects });
      if (!written.ok) {
        await Promise.all([record('failure'), drop()]);
        return refuse(res, written.error.code);
      }
      moved = true;

      const reason = await checkOwner(to);
      if (reason) {
        const back = await insist(() => deps.moveChatProject({ projectId, from: to, to: from }));
        moved = false;
        await Promise.all([record('failure'), drop()]);
        /** `not_found`: it went with the account before it could be given back. */
        return refuse(res, back.ok ? reason : back.error.code);
      }

      await tidy('the grant of the new owner stays', () =>
        deps.revokePermission(grantOf(projectId, to)),
      );
      if (leave) {
        await tidy('chats of the former owner stay', async () => {
          await deps.revokePermission(grantOf(projectId, from));
          await deps.releaseLostChats(from, { projectId });
        });
      } else {
        await tidy('the access of the former owner ends', async () => {
          await deps.keepChatProjectHold(projectId, from);
          await deps.grantPermission({
            ...grantOf(projectId, from),
            accessRoleId: AccessRoleIds.PROJECT_EDITOR,
            grantedBy: actor,
          });
        });
      }
      await record('success');
      return res.status(200).json({ projectId, owner: to });
    } catch (error) {
      /** Once written it holds, whatever failed after it. */
      await Promise.all([record?.(moved ? 'success' : 'failure'), moved ? undefined : drop?.()]);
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

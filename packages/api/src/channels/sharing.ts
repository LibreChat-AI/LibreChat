import { z } from 'zod';
import { AccessRoleIds, PrincipalType, ResourceType } from 'librechat-data-provider';
import {
  logger,
  getTenantId,
  slackShareKey,
  isSlackShareHeld,
  SlackBotSharingError,
} from '@librechat/data-schemas';
import type {
  SlackWorkspaceStorage,
  SlackBotShareJoin,
  SlackBotPermissionEntry,
} from '@librechat/data-schemas';
import type { Request, Response, NextFunction, RequestHandler, RequestParamHandler } from 'express';
import type { TPrincipal } from 'librechat-data-provider';
import type { PermissionPrincipal, createPrincipalService } from '~/acl/principals';
import type { PermissionWriteOptions } from '~/middleware/resources';
import type { SlackWorkspacePrincipal } from './workspaces';
import type { SlackManagerAudit } from './managers';
import type { ServerRequest } from '~/types/http';
import { permissionErrorBody, permissionErrorCode } from '~/acl/accessControlService';
import { runPermissionUpdate } from '~/middleware/resources';
import { getDirectoryAuthContext } from '~/acl/principals';
import { PERMISSION_AUDIT_UNAVAILABLE } from '~/acl/codes';
import { getSafeErrorMetadata } from '~/utils/errors';
import { auditSlackManagers } from './managers';

const ROLE = AccessRoleIds.SLACK_BOT_MANAGER;
/** The list of a workspace is full; its groups, roles and everyone have no such limit. */
const LIMIT = 'SLACK_BOT_MANAGERS_LIMIT';
/** Someone else changed who manages the bot since this person read it. */
const CHANGED = 'SLACK_BOT_SHARING_CHANGED';
/** The same person, group or role is to be added and removed at once. */
const BOTH = 'SLACK_BOT_SHARING_BOTH';
/** A save stopped after it began: what was removed is removed, and nothing was added. */
const INCOMPLETE = 'SLACK_BOT_SHARING_INCOMPLETE';
const OBJECT_ID = /^[a-f\d]{24}$/i;

const userSchema = z.object({ id: z.string().min(1), tenantId: z.string().nullish() });
const identifier = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[\w-]+$/);
const principalSchema = z
  .object({
    type: z.nativeEnum(PrincipalType),
    id: z.string().max(256).nullish(),
    accessRoleId: z.string().nullish(),
  })
  .passthrough();
const updateSchema = z
  .object({
    revision: identifier,
    updated: z.array(principalSchema).max(1000).default([]),
    removed: z.array(principalSchema).max(1000).default([]),
    public: z.boolean().optional(),
    publicAccessRoleId: z.string().optional(),
  })
  .strict();

type Update = z.infer<typeof updateSchema>;

export interface SlackBotShareChange {
  updatedPrincipals: PermissionPrincipal[];
  revokedPrincipals: PermissionPrincipal[];
}

/** One write of the entries, as the permission service of every share takes it. */
export type SlackBotShareWrite = SlackBotShareChange &
  PermissionWriteOptions & {
    resourceType: ResourceType;
    resourceId: string;
    grantedBy: string;
  };

type Audit = SlackManagerAudit;

type SaveResult = Awaited<ReturnType<SlackWorkspaceStorage['setBotManagers']>>;
type Changed = z.infer<typeof principalSchema>;

/** What a request asks for, as the save writes it, or why it is refused. */
type Reading =
  | {
      ok: true;
      /** The entries to add, verified; `public` is one of them. */
      prepared: PermissionPrincipal[];
      revoked: PermissionPrincipal[];
      /** The list of single people after the save. */
      userIds: string[];
    }
  | { ok: false; error: string; code?: string };

export interface SlackBotSharingHandlers {
  /** For `router.param('resourceType')`, so that no route of this type is reachable without it. */
  gate: RequestParamHandler;
  read: RequestHandler;
  write: RequestHandler;
}

/**
 * Who manages a Slack bot, behind the routes of the app's share dialog. Single people stay on the
 * list of the workspace, which older servers read and write too; groups, roles and everyone are
 * permission entries. Other resource types pass through.
 */
export function createSlackBotSharing(deps: {
  storage: Pick<SlackWorkspaceStorage, 'botSharing' | 'setBotManagers' | 'unshareBot'>;
  /** A Slack administrator: the only one who may see or change the sharing. */
  canManage: (principal: SlackWorkspacePrincipal) => Promise<boolean>;
  settings: () => Promise<{
    channels: {
      enabled: boolean;
      transport: string;
      maxBotManagers: number;
      slackApp?: { enabled?: boolean };
    };
  }>;
  entries: (resourceId: string) => Promise<SlackBotPermissionEntry[]>;
  roleExists: (name: string) => Promise<boolean>;
  /** Verifies users and groups as every other share does; drops the ones that do not exist. */
  prepare: ReturnType<typeof createPrincipalService>['prepare'];
  /** Whether this person may look people and groups up in the directory. */
  isDirectoryEnabled: Parameters<typeof getDirectoryAuthContext>[1];
  listing: Parameters<typeof runPermissionUpdate>[0]['listing'];
  audit: Omit<Audit, 'logger'>;
  write: (params: SlackBotShareWrite) => Promise<{ errors: unknown[] }>;
  configure: RequestHandler;
}): SlackBotSharingHandlers {
  const logError = (error: unknown) =>
    logger.error('[SlackBotSharing] Operation failed', getSafeErrorMetadata(error));

  /**
   * Runs `save` within the audit record of the permission update of the app's share dialog. `save`
   * calls `apply` to write the entries, and `join` makes that write part of the save.
   */
  const audited = (
    req: ServerRequest,
    actorId: string,
    resourceId: string,
    save: (
      apply: (
        change: SlackBotShareChange,
        join: SlackBotShareJoin,
      ) => Promise<{ errors: unknown[] }>,
    ) => Promise<SaveResult>,
  ) =>
    runPermissionUpdate({
      req,
      resourceType: ResourceType.SLACK_BOT,
      resourceId,
      listing: deps.listing,
      audit: { ...deps.audit, logger },
      write: (options) =>
        save((change, join) =>
          deps.write(
            join({
              ...change,
              ...options,
              resourceId,
              resourceType: ResourceType.SLACK_BOT,
              grantedBy: actorId,
            }),
          ),
        ),
    });

  const principalOf = (req: Request): SlackWorkspacePrincipal | null => {
    const user = userSchema.safeParse((req as ServerRequest).user);
    if (!user.success) return null;
    const tenantId = user.data.tenantId || undefined;
    if ((getTenantId() || undefined) !== tenantId) return null;
    return { id: user.data.id, tenantId };
  };

  const fail = (res: Response, error: unknown) => {
    logError(error);
    const status = (error as { statusCode?: number } | null)?.statusCode ?? 503;
    res.status(status).json({ error: 'unavailable', ...permissionErrorBody(error) });
  };

  const conflict = (res: Response) =>
    res.status(409).json({ error: 'workspace_changed', code: CHANGED });

  const invalid = (res: Response, error = 'invalid_principal') => res.status(400).json({ error });

  /** The workspace as its sharing screen sees it: only a connected one of a configured app. */
  async function current(req: Request) {
    const id = identifier.safeParse(req.params.resourceId);
    if (!id.success) return null;
    const [{ channels }, sharing] = await Promise.all([
      deps.settings(),
      deps.storage.botSharing(id.data),
    ]);
    const configured =
      channels.enabled && channels.transport === 'webhook' && channels.slackApp?.enabled === true;
    return configured && sharing
      ? { ...sharing, workspaceId: id.data, max: channels.maxBotManagers }
      : null;
  }

  /** The groups, roles and everyone who manage the bot now; one a save has taken away is not. */
  async function sharedWith(workspace: NonNullable<Awaited<ReturnType<typeof current>>>) {
    const stored = await deps.entries(workspace.resourceId);
    return stored.filter(
      (entry) => !isSlackShareHeld(workspace.revoking, { ...entry, _id: entry.id }),
    );
  }

  /** Who manages the bot now, as one value to compare. */
  async function inEffect(workspace: NonNullable<Awaited<ReturnType<typeof current>>>) {
    const entries = await sharedWith(workspace);
    return [
      ...workspace.managers.map(({ id }) => slackShareKey(PrincipalType.USER, id)),
      ...entries.map((entry) => slackShareKey(entry.principalType, `${entry.principalId}`)),
    ]
      .sort()
      .join();
  }

  /**
   * Whether the audit log refused this save and nothing of it is in effect. Only then is that the
   * answer; after anything else, and when it cannot be read, part of the change may have stayed.
   */
  async function refusedWhole(req: Request, cause: unknown, before: string): Promise<boolean> {
    if (permissionErrorCode(cause)?.code !== PERMISSION_AUDIT_UNAVAILABLE) return false;
    try {
      const now = await current(req);
      return now != null && (await inEffect(now)) === before;
    } catch (error) {
      logError(error);
      return false;
    }
  }

  async function read(req: Request, res: Response): Promise<void> {
    const workspace = await current(req);
    if (!workspace) {
      res.sendStatus(404);
      return;
    }
    const entries = await sharedWith(workspace);
    const people: TPrincipal[] = workspace.managers.map(({ id, name, email, avatar }) => ({
      type: PrincipalType.USER,
      id,
      name,
      email,
      avatar,
      source: 'local',
      idOnTheSource: id,
      accessRoleId: ROLE,
    }));
    const shared = entries.flatMap((entry): TPrincipal[] => {
      if (entry.principalType === PrincipalType.GROUP && entry.groupInfo) {
        const { id, name, email, description, avatar, source, idOnTheSource } = entry.groupInfo;
        return [
          {
            type: PrincipalType.GROUP,
            id,
            name,
            email,
            description,
            avatar,
            source: source === 'entra' ? 'entra' : 'local',
            idOnTheSource: idOnTheSource || id,
            accessRoleId: ROLE,
          },
        ];
      }
      if (entry.principalType !== PrincipalType.ROLE) return [];
      const name = `${entry.principalId}`;
      return [
        {
          type: PrincipalType.ROLE,
          id: name,
          name,
          description: `System role: ${name}`,
          accessRoleId: ROLE,
        },
      ];
    });
    const everyone = entries.some((entry) => entry.principalType === PrincipalType.PUBLIC);
    res.json({
      resourceType: ResourceType.SLACK_BOT,
      resourceId: workspace.workspaceId,
      revision: workspace.revision,
      principals: [...people, ...shared],
      public: everyone,
      ...(everyone && { publicAccessRoleId: ROLE }),
    });
  }

  /** The request as additions and removals, with `public` as a principal like the others. */
  function changes(input: Update): { granted: Update['updated']; revoked: Update['removed'] } {
    const everyone = { type: PrincipalType.PUBLIC, id: null };
    const granted = [...input.updated];
    const revoked = [...input.removed];
    if (input.public === true)
      granted.push({ ...everyone, accessRoleId: input.publicAccessRoleId });
    if (input.public === false) revoked.push(everyone);
    /* As in every share: taking everyone off wins over adding everyone in the same request. */
    const off = revoked.some((principal) => principal.type === PrincipalType.PUBLIC);
    return {
      granted: off
        ? granted.filter((principal) => principal.type !== PrincipalType.PUBLIC)
        : granted,
      revoked,
    };
  }

  const isUser = (principal: { type: PrincipalType }) => principal.type === PrincipalType.USER;

  /** One spelling for one thing: no space around a name or an id, and ids in lowercase. */
  function spelled(principal: Changed): Changed {
    if (principal.type === PrincipalType.PUBLIC) return { ...principal, id: null };
    const id = principal.id?.trim();
    if (principal.type === PrincipalType.ROLE) return { ...principal, id };
    return { ...principal, id: id && OBJECT_ID.test(id) ? id.toLowerCase() : id };
  }

  /** Whether an entry names something that can be stored; a directory entry may not have an id yet. */
  function isNamed(principal: Changed, adding: boolean): boolean {
    if (principal.type === PrincipalType.PUBLIC) return true;
    if (adding && !principal.id) return Boolean(principal.source);
    if (principal.type === PrincipalType.ROLE) return Boolean(principal.id);
    return OBJECT_ID.test(principal.id ?? '') || (adding && Boolean(principal.source));
  }

  function isBoth(granted: Changed[], revoked: Changed[]): boolean {
    const keys = new Set(revoked.map(({ type, id }) => slackShareKey(type, id?.toString())));
    return granted.some(
      ({ type, id }) => id != null && keys.has(slackShareKey(type, id.toString())),
    );
  }

  /** Every role named exists. One only to be taken off may instead be one the bot is shared with. */
  async function rolesExist(
    granted: Changed[],
    revoked: Changed[],
    resourceId: string,
  ): Promise<boolean> {
    const names = (principals: Changed[]) =>
      principals
        .filter((principal) => principal.type === PrincipalType.ROLE)
        .map((principal) => principal.id as string);
    const added = names(granted);
    const named = [...new Set([...added, ...names(revoked)])];
    const found = await Promise.all(named.map((name) => deps.roleExists(name)));
    const missing = named.filter((_, index) => !found[index]);
    if (!missing.length) return true;
    if (missing.some((name) => added.includes(name))) return false;
    const entries = await deps.entries(resourceId);
    return missing.every((name) =>
      entries.some(
        (entry) => entry.principalType === PrincipalType.ROLE && `${entry.principalId}` === name,
      ),
    );
  }

  const refused = (error: string, code?: string) => ({ ok: false as const, error, code });
  const INVALID = refused('invalid_principal');
  const CONFLICTING = refused('conflicting_principals', BOTH);
  const FULL = refused('too_many_managers', LIMIT);

  /**
   * The one reading of a request. Each entry is spelled and checked here, and the save takes only
   * what this returns, so no check can see another value than the write does.
   */
  async function readChange(
    req: ServerRequest,
    workspace: NonNullable<Awaited<ReturnType<typeof current>>>,
    input: Update,
  ): Promise<Reading> {
    const asked = changes(input);
    const granted = asked.granted.map(spelled);
    const revoked = asked.revoked.map(spelled);
    if (granted.some((principal) => principal.accessRoleId !== ROLE))
      return refused('invalid_role');
    if (
      !granted.every((principal) => isNamed(principal, true)) ||
      !revoked.every((principal) => isNamed(principal, false))
    )
      return INVALID;
    if (isBoth(granted, revoked)) return CONFLICTING;
    if (!(await rolesExist(granted, revoked, workspace.resourceId))) return INVALID;

    const listed = workspace.managers.map((manager) => manager.id);
    const removed = new Set(revoked.filter(isUser).map((principal) => principal.id));
    const after = (chosen: string[]) => [
      ...new Set([...listed.filter((id) => chosen.includes(id) || !removed.has(id)), ...chosen]),
    ];
    /* A list above a lowered limit can still lose people, but takes no new one. */
    const isFull = (chosen: string[]) =>
      chosen.some((id) => !listed.includes(id)) && after(chosen).length > workspace.max;
    /* A directory entry has no id until it is prepared, and may name someone already listed. */
    if (isFull(granted.filter(isUser).flatMap(({ id }) => (id ? [id] : [])))) return FULL;

    /* Last of the checks: it may record a directory account or group that is new to the app. */
    const verified = await deps.prepare(
      granted as PermissionPrincipal[],
      getDirectoryAuthContext(req.user, deps.isDirectoryEnabled),
      req.config,
    );
    if (verified.length !== granted.length) return INVALID;
    const prepared = verified.map((principal) =>
      principal.type === PrincipalType.USER || principal.type === PrincipalType.GROUP
        ? { ...principal, id: `${principal.id}`.toLowerCase() }
        : principal,
    );
    if (isBoth(prepared as Changed[], revoked)) return CONFLICTING;
    const chosen = prepared.filter(isUser).map((principal) => `${principal.id}`);
    if (isFull(chosen)) return FULL;
    return {
      ok: true,
      prepared,
      revoked: revoked as PermissionPrincipal[],
      userIds: after(chosen),
    };
  }

  /**
   * Checks everything before the first write, then saves it as one change (see the storage's
   * `setBotManagers`), so that a refusal leaves everything as it was.
   */
  async function write(req: Request, res: Response, actorId: string): Promise<void> {
    const input = updateSchema.safeParse(req.body);
    if (!input.success) {
      invalid(res, 'invalid_request');
      return;
    }
    const workspace = await current(req);
    if (!workspace) {
      res.sendStatus(404);
      return;
    }
    if (workspace.revision !== input.data.revision) {
      conflict(res);
      return;
    }
    const change = await readChange(req as ServerRequest, workspace, input.data);
    if (!change.ok) {
      res.status(400).json({ error: change.error, ...(change.code && { code: change.code }) });
      return;
    }

    const { prepared, userIds } = change;
    const added = prepared.filter((principal) => !isUser(principal));
    const taken = change.revoked.filter((principal) => !isUser(principal));
    const share = ({ type, id }: PermissionPrincipal) => ({ type, id: id ?? null });
    const list = {
      workspaceId: workspace.workspaceId,
      revision: input.data.revision,
      userIds,
      actorId,
      maxManagers: Math.max(workspace.max, workspace.managers.length),
    };
    /* What an unfinished save still holds is cleared by the next one, also one of people alone. */
    const shares = added.length || taken.length || workspace.revoking.length;
    const before = shares ? await inEffect(workspace) : null;
    const result = await auditSlackManagers({
      req: req as ServerRequest,
      resourceId: workspace.resourceId,
      previous: workspace.managers.map(({ id }) => id),
      userIds,
      audit: { ...deps.audit, logger },
      save: async () =>
        shares
          ? await audited(req as ServerRequest, actorId, workspace.resourceId, (apply) =>
              deps.storage.setBotManagers({
                ...list,
                granted: added.map(share),
                revoked: taken.map(share),
                roleExists: deps.roleExists,
                write: async (held, join) => {
                  const granting = new Set(added.map(({ type, id }) => slackShareKey(type, id)));
                  const { errors } = await apply(
                    {
                      updatedPrincipals: added,
                      revokedPrincipals: held.filter(
                        ({ type, id }) => !granting.has(slackShareKey(type, id)),
                      ) as PermissionPrincipal[],
                    },
                    join,
                  );
                  if (errors.length) throw new Error('Slack bot shares could not be written');
                },
              }),
            )
          : deps.storage.setBotManagers(list),
    }).catch(async (error) => {
      if (
        before == null ||
        !(error instanceof SlackBotSharingError) ||
        !(await refusedWhole(req, error.cause, before))
      )
        throw error;
      throw error.cause;
    });
    if (!result.ok) {
      if (result.code === 'workspace_changed') conflict(res);
      else invalid(res);
      return;
    }
    /* Taking everyone off wins, so the answer says what was saved. */
    const everyone =
      input.data.public && !change.revoked.some(({ type }) => type === PrincipalType.PUBLIC);
    res.json({
      message: 'Permissions updated successfully',
      revision: result.revision,
      results: {
        principals: prepared.filter((principal) => principal.type !== PrincipalType.PUBLIC),
        ...(input.data.public !== undefined && { public: everyone }),
        ...(everyone && { publicAccessRoleId: ROLE }),
      },
    });
  }

  /** A save that failed after it began to write says which way it left things. */
  async function failed(req: Request, res: Response, error: unknown): Promise<void> {
    if (!(error instanceof SlackBotSharingError)) {
      fail(res, error);
      return;
    }
    if (error.code === 'workspace_changed') {
      conflict(res);
      return;
    }
    logError(error.cause ?? error);
    /* The workspace may have been disconnected while its entries were written. */
    await deps.storage.unshareBot(`${req.params.resourceId}`);
    res.status(503).json({ error: 'sharing_incomplete', code: INCOMPLETE });
  }

  const only =
    (action: (req: Request, res: Response, next: NextFunction) => void): RequestHandler =>
    (req, res, next) => {
      if (req.params.resourceType !== ResourceType.SLACK_BOT) {
        next();
        return;
      }
      action(req, res, next);
    };

  return {
    gate: (req, res, next, resourceType) => {
      if (resourceType !== ResourceType.SLACK_BOT) {
        next();
        return;
      }
      res.set('Cache-Control', 'no-store');
      const principal = principalOf(req);
      if (!principal) {
        res.status(403).json({ error: 'forbidden' });
        return;
      }
      deps.canManage(principal).then(
        (allowed) => (allowed ? next() : res.status(403).json({ error: 'forbidden' })),
        (error) => fail(res, error),
      );
    },
    read: only((req, res) => {
      read(req, res).catch((error) => fail(res, error));
    }),
    write: only((req, res) => {
      deps.configure(req, res, (refused?: unknown) => {
        const principal = principalOf(req);
        if (refused || !principal) {
          fail(res, refused);
          return;
        }
        write(req, res, principal.id)
          .catch((error) => failed(req, res, error))
          .catch((error) => fail(res, error));
      });
    }),
  };
}

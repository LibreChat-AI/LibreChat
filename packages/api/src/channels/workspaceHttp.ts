import { z } from 'zod';
import { configureSlackAppSchema } from 'librechat-data-provider';
import { getTenantId, tenantStorage } from '@librechat/data-schemas';
import type {
  AppConfig,
  SlackWorkspaceStorage,
  DiscordBrowserSessionStorage,
} from '@librechat/data-schemas';
import type {
  SlackWorkspace,
  SlackAppRegistration,
  SlackWorkspaceManifest,
} from 'librechat-data-provider';
import type { Request, Response, RequestHandler } from 'express';
import type {
  SlackWorkspaceService,
  SlackWorkspacePrincipal,
  SlackGatewayState,
} from './workspaces';
import type { GetAppConfigOptions } from '~/app/service';
import type { SlackManagerAudit } from './managers';
import type { ServerRequest } from '~/types/http';
import { SLACK_WORKSPACE_CALLBACK_PATH, missingSlackScopes, slackPublicURL } from './workspaces';
import { createOAuthBrowserBinding, oauthBrowserClaimsSchema } from '~/oauth/browser';
import { getAppConfigOptionsFromUser } from '~/app/service';
import { buildSlackWorkspaceManifest } from './manifest';
import { getSafeErrorMetadata } from '~/utils/errors';
import { getOAuthCallbackUrl } from '~/oauth/url';
import { auditSlackManagers } from './managers';

const principalSchema = z.object({ id: z.string().min(1), tenantId: z.string().nullish() });
const identifier = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[\w-]+$/);
const appId = z
  .string()
  .regex(/^A[A-Z0-9]+$/)
  .max(256);
const configureBody = configureSlackAppSchema;
const connectBody = z
  .object({ workspaceId: identifier.optional(), appId: appId.optional() })
  .strict();
const pageQuery = z.object({ cursor: identifier.optional() }).strict();
const SLACK_INSTALL_COOKIE = 'slack_install';
/** Ask the person to sign in and start again, on the sign-in error page. */
const SESSION_REQUIRED = 'session_required';

interface SlackWebhookSetup {
  redirectUri: string;
  eventsBaseUrl: string;
  interactionsBaseUrl: string;
  commandsBaseUrl?: string;
  manifest?: SlackWorkspaceManifest;
}

export interface SlackWorkspaceHandlers {
  apps: RequestHandler;
  configureApp: RequestHandler;
  openSetup: RequestHandler;
  removeApp: RequestHandler;
  list: RequestHandler;
  get: RequestHandler;
  connect: RequestHandler;
  disconnect: RequestHandler;
  remove: RequestHandler;
  cancel: RequestHandler;
  callback: RequestHandler;
  managers: RequestHandler;
  searchManagers: RequestHandler;
  updateManagers: RequestHandler;
}

/** Names the scopes an active installation lacks, so an administrator knows to reconnect it. */
function missing(
  workspace: Pick<SlackWorkspace, 'status' | 'scopes'>,
  nativeSessions: boolean,
  requireSlackLinkEmailMatch?: boolean,
): Pick<SlackWorkspace, 'missingScopes'> {
  if (workspace.status !== 'active') return {};
  const missingScopes = missingSlackScopes(
    workspace.scopes,
    nativeSessions,
    requireSlackLinkEmailMatch,
  );
  return missingScopes.length ? { missingScopes } : {};
}

/** The manifest for a registered app, whose Slack-assigned ID lets the webhook URLs be filled in. */
function appManifest(
  settings: {
    configured: boolean;
    nativeSessions: boolean;
    requireSlackLinkEmailMatch?: boolean;
    setup?: SlackWebhookSetup;
  },
  tenantId: string | undefined,
  { appId, name }: Pick<SlackAppRegistration, 'appId' | 'name'>,
): SlackWorkspaceManifest | undefined {
  const { setup } = settings;
  if (!settings.configured || !setup) return undefined;
  try {
    return buildSlackWorkspaceManifest({
      name,
      redirectUri: setup.redirectUri,
      nativeSessions: settings.nativeSessions,
      requireSlackLinkEmailMatch: settings.requireSlackLinkEmailMatch,
      tenantId: tenantId || '_',
      appId,
      eventsBaseUrl: setup.eventsBaseUrl,
      interactionsBaseUrl: setup.interactionsBaseUrl,
      commandsBaseUrl: setup.commandsBaseUrl,
    });
  } catch {
    /* A deployment URL that is not public HTTPS yet leaves the app without a manifest. */
    return undefined;
  }
}

/** Browser routes additionally require JWT auth and same-origin protection on writes. */
export function createSlackWorkspaceHandlers(deps: {
  service: SlackWorkspaceService;
  storage: SlackWorkspaceStorage;
  audit: SlackManagerAudit;
  readConfig: (options?: GetAppConfigOptions) => Promise<AppConfig>;
  settings: () => Promise<{
    configured: boolean;
    /** The gateway's setting, against which stored installations are checked for missing scopes. */
    nativeSessions: boolean;
    requireSlackLinkEmailMatch?: boolean;
    pageSize: number;
    maxBotManagers: number;
    setup?: SlackWebhookSetup;
  }>;
  canManage: (principal: SlackWorkspacePrincipal) => Promise<boolean>;
  /** Which of these workspaces have a route; absent, the list says nothing about routes. */
  routed?: (workspaceIds: string[]) => Promise<string[]>;
  /** What the gateways that check in can do; absent, the detail omits the check. */
  gateway?: () => Promise<SlackGatewayState>;
  browserSessions: DiscordBrowserSessionStorage;
  sessionSecret: string;
  publicBaseUrl: string;
  clientBaseUrl: string;
  logError: (metadata: ReturnType<typeof getSafeErrorMetadata>) => void;
  now?: () => number;
}): SlackWorkspaceHandlers {
  const now = deps.now ?? Date.now;
  /** Loads app config using the same user-then-tenant fallback as `configMiddleware`. */
  const readAuditConfig = async (
    user: ServerRequest['user'] | undefined,
    tenantId: string | undefined,
  ): Promise<AppConfig> => {
    if (!user) return deps.readConfig({ tenantId });
    try {
      return await deps.readConfig(getAppConfigOptionsFromUser(user, tenantId));
    } catch (error) {
      deps.logError(getSafeErrorMetadata(error));
      return deps.readConfig({ tenantId });
    }
  };
  const binding = createOAuthBrowserBinding({
    cookie: SLACK_INSTALL_COOKIE,
    issuer: 'librechat:slack:oauth',
    audience: 'slack-installation',
    schema: oauthBrowserClaimsSchema,
    cookiePath: new URL(getOAuthCallbackUrl(deps.publicBaseUrl, '/api/channels/workspaces'))
      .pathname,
    callbackPath: SLACK_WORKSPACE_CALLBACK_PATH,
    sessionSecret: deps.sessionSecret,
    browserSessions: deps.browserSessions,
  });
  const browser =
    (
      action: (req: Request, res: Response, principal: SlackWorkspacePrincipal) => Promise<void>,
    ): RequestHandler =>
    async (req, res) => {
      res.set('Cache-Control', 'no-store');
      const user = principalSchema.safeParse(req.user);
      if (!user.success) {
        res.status(401).json({ ok: false, error: { code: 'forbidden' } });
        return;
      }
      const principal = { id: user.data.id, tenantId: user.data.tenantId || undefined };
      if ((getTenantId() || undefined) !== principal.tenantId) {
        res.status(403).json({ ok: false, error: { code: 'forbidden' } });
        return;
      }
      try {
        await action(req, res, principal);
      } catch (error) {
        deps.logError(getSafeErrorMetadata(error));
        res.status(503).json({ ok: false, error: { code: 'unavailable' } });
      }
    };

  const workspaceAction = (action: 'disconnect' | 'remove') =>
    browser(async (req, res, principal) => {
      const id = identifier.safeParse(req.params.workspaceId);
      const body = z.object({ revision: identifier }).strict().safeParse(req.body);
      if (!id.success || !body.success) {
        res.status(400).json({ ok: false, error: { code: 'workspace_changed' } });
        return;
      }
      const result = await deps.service[action](principal, id.data, body.data.revision);
      if (!result.ok) res.status(result.error.code === 'forbidden' ? 403 : 409).json(result);
      else res.sendStatus(204);
    });

  return {
    searchManagers: browser(async (req, res, principal) => {
      if (!(await deps.canManage(principal))) {
        res.sendStatus(403);
        return;
      }
      const id = identifier.safeParse(req.params.workspaceId);
      const query = z
        .object({ q: z.string().trim().min(2) })
        .strict()
        .safeParse(req.query);
      if (!id.success || !query.success) {
        res.sendStatus(400);
        return;
      }
      const settings = await deps.settings();
      if (!settings.configured) {
        res.sendStatus(404);
        return;
      }
      const managers = await deps.storage.searchBotManagers(
        id.data,
        query.data.q,
        settings.pageSize,
      );
      if (!managers) {
        res.sendStatus(404);
        return;
      }
      res.json(managers);
    }),
    managers: browser(async (req, res, principal) => {
      if (!(await deps.canManage(principal))) {
        res.sendStatus(403);
        return;
      }
      const id = identifier.safeParse(req.params.workspaceId);
      if (!id.success) {
        res.sendStatus(400);
        return;
      }
      const [settings, current] = await Promise.all([
        deps.settings(),
        deps.storage.botManagers(id.data),
      ]);
      if (!settings.configured || !current) {
        res.sendStatus(404);
        return;
      }
      res.json({ ...current, maxManagers: settings.maxBotManagers });
    }),
    updateManagers: browser(async (req, res, principal) => {
      if (!(await deps.canManage(principal))) {
        res.sendStatus(403);
        return;
      }
      const id = identifier.safeParse(req.params.workspaceId);
      const input = z
        .object({ revision: identifier, userIds: z.array(z.string().regex(/^[a-f\d]{24}$/i)) })
        .strict()
        .safeParse(req.body);
      if (!id.success || !input.success) {
        res.sendStatus(400);
        return;
      }
      const settings = await deps.settings();
      if (!settings.configured) {
        res.sendStatus(404);
        return;
      }
      if (new Set(input.data.userIds).size > settings.maxBotManagers) {
        res.status(400).json({ error: 'too_many_managers' });
        return;
      }
      const current = await deps.storage.botSharing(id.data);
      if (!current || current.revision !== input.data.revision) {
        res.status(409).json({ error: 'workspace_changed' });
        return;
      }
      const serverReq = req as ServerRequest;
      serverReq.config ??= await readAuditConfig(serverReq.user, principal.tenantId);
      const result = await auditSlackManagers({
        req: serverReq,
        resourceId: current.resourceId,
        previous: current.managers.map(({ id }) => id),
        userIds: input.data.userIds,
        audit: deps.audit,
        save: () =>
          deps.storage.setBotManagers({
            workspaceId: id.data,
            revision: input.data.revision,
            userIds: input.data.userIds,
            actorId: principal.id,
            maxManagers: settings.maxBotManagers,
          }),
      });
      if (!result.ok) {
        res.status(409).json({ error: result.code });
        return;
      }
      res.json({ revision: result.revision });
    }),
    apps: browser(async (req, res, principal) => {
      const page = pageQuery.safeParse(req.query);
      if (!page.success) {
        res.sendStatus(400);
        return;
      }
      const [settings, canManage] = await Promise.all([deps.settings(), deps.canManage(principal)]);
      const stored = canManage
        ? await deps.storage.apps(page.data.cursor, settings.pageSize)
        : { apps: [] };
      const apps = stored.apps.map((app) => {
        const manifest = appManifest(settings, principal.tenantId, app);
        return manifest ? { ...app, manifest } : app;
      });
      res.json({
        configured: settings.configured,
        canManage,
        setup: canManage ? settings.setup : undefined,
        ...stored,
        apps,
      });
    }),
    configureApp: browser(async (req, res, principal) => {
      const input = configureBody.safeParse(req.body);
      if (!input.success) {
        const long = input.error.issues.some(
          ({ code, path }) => code === 'too_big' && path[0] === 'name',
        );
        res
          .status(400)
          .json({ ok: false, error: { code: long ? 'name_too_long' : 'invalid_install' } });
        return;
      }
      if (!(await deps.settings()).configured) {
        res.sendStatus(404);
        return;
      }
      const result = await deps.service.configureApp(principal, input.data);
      if (!result.ok) res.status(result.error.code === 'forbidden' ? 403 : 409).json(result);
      else res.json(result.value);
    }),
    /* Sent by the screen that creates the app, so that Slack's first address check is answered. */
    openSetup: browser(async (_req, res, principal) => {
      if (!(await deps.canManage(principal))) {
        res.sendStatus(403);
        return;
      }
      if (!(await deps.settings()).configured) {
        res.sendStatus(404);
        return;
      }
      await deps.storage.openSetup(new Date(now()));
      res.sendStatus(204);
    }),
    removeApp: browser(async (req, res, principal) => {
      const body = z.object({ revision: identifier }).strict().safeParse(req.body);
      const parsed = z.object({ appId, revision: identifier }).safeParse({
        appId: req.params.appId,
        revision: body.success ? body.data.revision : undefined,
      });
      if (!parsed.success) {
        res.sendStatus(400);
        return;
      }
      const result = await deps.service.removeApp(
        principal,
        parsed.data.appId,
        parsed.data.revision,
      );
      if (!result.ok) res.status(result.error.code === 'forbidden' ? 403 : 409).json(result);
      else res.sendStatus(204);
    }),
    get: browser(async (req, res, principal) => {
      const id = identifier.safeParse(req.params.workspaceId);
      if (!id.success) {
        res.sendStatus(400);
        return;
      }
      const [workspace, settings, canManage, gateway] = await Promise.all([
        deps.storage.metadata(id.data, principal.id),
        deps.settings(),
        deps.canManage(principal),
        deps.gateway?.(),
      ]);
      /* Anyone else gets the answer for a workspace that does not exist. */
      if (!workspace || !(canManage || workspace.canManageBot === true)) {
        res.sendStatus(404);
        return;
      }
      res.json({
        configured: settings.configured,
        canManage,
        /* Only Slack administrators share who manages the bot; the screen hides it from others. */
        canShare: canManage,
        ...(settings.configured && gateway ? { gatewaySeen: gateway.seen } : {}),
        ...(settings.configured && gateway?.outdated ? { gatewayOutdated: true } : {}),
        workspace: {
          ...workspace,
          ...missing(workspace, settings.nativeSessions, settings.requireSlackLinkEmailMatch),
          canManageBot: true,
        },
      });
    }),
    list: browser(async (req, res, principal) => {
      const page = pageQuery.safeParse(req.query);
      if (!page.success) {
        res.status(400).json({ ok: false, error: { code: 'invalid_page' } });
        return;
      }
      const [settings, canManage] = await Promise.all([deps.settings(), deps.canManage(principal)]);
      const workspaces = await deps.storage.list(
        page.data.cursor,
        settings.pageSize,
        canManage ? undefined : principal.id,
      );
      /* Only someone who can choose an agent is told that none answers. */
      const managed = workspaces.workspaces
        .filter(({ status, canManageBot }) => status === 'active' && (canManage || canManageBot))
        .map(({ workspaceId }) => workspaceId);
      const routed =
        settings.configured && deps.routed && managed.length
          ? new Set(await deps.routed(managed))
          : undefined;
      res.json({
        configured: settings.configured,
        canManage,
        ...workspaces,
        workspaces: workspaces.workspaces.map((workspace) => ({
          ...workspace,
          ...missing(workspace, settings.nativeSessions, settings.requireSlackLinkEmailMatch),
          canManageBot: canManage || workspace.canManageBot === true,
          ...(routed &&
            managed.includes(workspace.workspaceId) &&
            !routed.has(workspace.workspaceId) && { unrouted: true }),
        })),
      });
    }),
    connect: browser(async (req, res, principal) => {
      const body = connectBody.safeParse(req.body);
      if (!body.success) {
        res.status(400).json({ ok: false, error: { code: 'invalid_install' } });
        return;
      }
      const session = await binding.session(req, principal.id);
      if (!session || session.userId !== principal.id || session.tenantId !== principal.tenantId) {
        res.status(409).json({ ok: false, error: { code: 'reauthenticate' } });
        return;
      }
      const result = await deps.service.start(principal, body.data.workspaceId, body.data.appId);
      if (!result.ok) {
        res.status(result.error.code === 'forbidden' ? 403 : 409).json(result);
        return;
      }
      binding.issue(
        res,
        {
          userId: principal.id,
          tenantId: principal.tenantId,
          sessionId: session.sessionId,
          flowId: result.value.flowId,
        },
        result.value.expiresInSeconds * 1000,
      );
      res.json(result.value);
    }),
    disconnect: workspaceAction('disconnect'),
    remove: workspaceAction('remove'),
    cancel: browser(async (req, res, principal) => {
      if (!/^[a-f0-9]{64}$/.test(req.params.flowId)) {
        res.status(400).json({ ok: false, error: { code: 'invalid_install' } });
        return;
      }
      const result = await deps.service.cancel(principal, req.params.flowId);
      if (!result.ok) res.status(403).json(result);
      else res.sendStatus(204);
    }),
    callback: (async (req, res) => {
      res.set('Cache-Control', 'no-store');
      let flowId: string | undefined;
      const landing = (path: string, params: Record<string, string | undefined>) => {
        const url = slackPublicURL(getOAuthCallbackUrl(deps.clientBaseUrl, path));
        for (const [key, value] of Object.entries(params)) {
          if (value !== undefined) url.searchParams.set(key, value);
        }
        return url.toString();
      };
      const fail = (code = 'callback_failed') => {
        try {
          res.redirect(landing('/oauth/error', { error: code, flow: flowId }));
        } catch (error) {
          deps.logError(getSafeErrorMetadata(error));
          res.status(503).json({ ok: false, error: { code: 'unavailable' } });
        }
      };
      try {
        if (typeof req.query.state !== 'string') {
          fail(SESSION_REQUIRED);
          return;
        }
        const flow = await deps.service.flow(req.query.state);
        const claims = flow && binding.read(req, flow.stateHash);
        if (
          !flow ||
          !claims ||
          claims.userId !== flow.userId ||
          claims.tenantId !== (flow.tenantId || undefined)
        ) {
          fail(SESSION_REQUIRED);
          return;
        }
        binding.clear(res, claims.flowId);
        if (!binding.owns(req, res, claims) || !(await binding.live(req, claims))) {
          fail(SESSION_REQUIRED);
          return;
        }
        const claimed = await tenantStorage.run({ tenantId: flow.tenantId }, () =>
          deps.service.claim(flow),
        );
        if (!claimed) {
          fail(SESSION_REQUIRED);
          return;
        }
        flowId = claimed.stateHash;
        const code = req.query.code;
        const result = await tenantStorage.run({ tenantId: flow.tenantId }, async () => {
          try {
            if (req.query.error || typeof code !== 'string')
              return { ok: false, error: { code: 'slack_refused' } } as const;
            return await deps.service.finish(
              claimed,
              code,
              () => binding.live(req, claims),
              async (resourceId, userId, save) => {
                const config = await readAuditConfig(undefined, claimed.tenantId);
                let installed: Awaited<ReturnType<typeof save>> = null;
                await auditSlackManagers({
                  // The browser session owns this claimed flow; the public callback has no JWT user.
                  req: {
                    ...req,
                    headers: req.headers,
                    ip: req.ip,
                    socket: req.socket,
                    config,
                    user: { id: userId, tenantId: claimed.tenantId },
                  } as ServerRequest,
                  resourceId,
                  previous: [],
                  userIds: [userId],
                  audit: deps.audit,
                  save: async () => {
                    installed = await save();
                    return installed?.ok
                      ? { ok: true, revision: installed.workspace.revision }
                      : { ok: false, code: 'workspace_changed' };
                  },
                });
                return installed;
              },
            );
          } finally {
            await deps.service.retire(claimed);
          }
        });
        if (!result.ok) {
          const { code: reason } = result.error;
          /* Cancel on Slack's own page is the person's choice, so the client can say that. */
          if (req.query.error === 'access_denied') fail('access_denied');
          else fail(reason === 'signed_out' ? SESSION_REQUIRED : `slack_${reason}`);
          return;
        }
        res.redirect(landing('/oauth/success', { serverName: 'Slack', flow: flowId }));
      } catch (error) {
        deps.logError(getSafeErrorMetadata(error));
        fail();
      }
    }) as RequestHandler,
  };
}

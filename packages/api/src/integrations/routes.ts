import express from 'express';
import jwt from 'jsonwebtoken';
import { logger, getTenantId, tenantStorage } from '@librechat/data-schemas';
import { EModelEndpoint, integrationFeatures } from 'librechat-data-provider';
import type {
  TAgentsEndpoint,
  TIntegrationConnectStart,
  TIntegrationDisconnect,
  IntegrationFeature,
  TIntegrationList,
} from 'librechat-data-provider';
import type { IntegrationAccounts, AppConfig } from '@librechat/data-schemas';
import type { Request, Response, Router, RequestHandler } from 'express';
import type { AppConfigUserLike, GetAppConfigOptions } from '~/app/service';
import type { IntegrationService, IntegrationState } from './service';
import type { PullRequestOAuthStore } from '~/pulls/oauth';
import type { PullRequestFetch } from '~/pulls/shared';
import type { GitHubIntegration } from './settings';
import type { ServerRequest } from '~/types';
import {
  setOAuthSession,
  validateOAuthCsrf,
  setOAuthCsrfCookie,
  validateOAuthSession,
  OAUTH_MISMATCH_COOKIE,
  OAUTH_MISMATCH_MAX_AGE,
  setOAuthMismatchCookie,
  clearOAuthMismatchCookie,
} from '~/oauth/csrf';
import {
  AccountMismatchError,
  createIntegrationService,
  INTEGRATION_OAUTH_CALLBACK_PATH,
} from './service';
import { supportsIntegrationPulls, resolvePullRequestHost } from '~/pulls/settings';
import { normalizeOAuthErrorCode } from '~/mcp/oauth/errors';
import { createTermsRouteGate } from '~/middleware/terms';
import { readPullRequestConfig } from '~/pulls/handler';
import { resolveGitHubIntegration } from './settings';
import { getOAuthCallbackUrl } from '~/oauth/url';
import { getSafeErrorMetadata } from '~/utils';
import { getBasePath } from '~/utils/path';
import { isRecord } from '~/pulls/shared';

const MISMATCH_AUDIENCE = 'librechat:integration-mismatch';
const MAX_MISMATCH_ENTRIES = 4;

type Env = Readonly<Record<string, string | undefined>>;
const pick = ({ host, client }: GitHubIntegration) => ({ host, client });
const idOf = (req: ServerRequest) => (req.params as { id?: string }).id ?? '';

const isFeature = (value: unknown): value is IntegrationFeature =>
  typeof value === 'string' && (integrationFeatures as readonly string[]).includes(value);

/** `?features=pulls,events`, each known feature once; empty when any is unknown. */
function parseFeatures(value: unknown): IntegrationFeature[] {
  if (typeof value !== 'string' || value === '') return [];
  const parts = value.split(',');
  return parts.every(isFeature) ? Array.from(new Set(parts)) : [];
}

/** Owner-only routes; the callback is trusted only through its signed `state` plus the CSRF or
 *  session cookie of the browser that started the flow. Failures answer with a stable `code`. */
export function createIntegrationHandlers(deps: {
  service: IntegrationService;
  getAppConfig: (options: GetAppConfigOptions) => Promise<AppConfig>;
  /** The user a callback's signed state names; null if gone. */
  getUser: (userId: string) => Promise<AppConfigUserLike | null>;
  env: Env;
  /** Ends what a disconnected account backed, such as its event connections. */
  onDisconnect?: (userId: string, accountId: string) => Promise<TIntegrationDisconnect | null>;
}) {
  /** `integrations` is operator configuration, so it is read from the base config only. */
  async function configFor(
    user: AppConfigUserLike | null | undefined,
  ): Promise<GitHubIntegration | null> {
    const { base: config, settings } = await readPullRequestConfig(deps.getAppConfig, user);
    const gh = resolveGitHubIntegration(config?.integrations, deps.env);
    const agents = config?.endpoints?.[EModelEndpoint.agents] as TAgentsEndpoint | undefined;
    // Only offer a replacement for the legacy sign-in when lookups use this host.
    if (gh?.features.pulls && !supportsIntegrationPulls(settings, gh.host)) {
      gh.features.pulls = false;
    }
    if (gh?.features.events && resolvePullRequestHost(agents?.events?.github?.host) !== gh.host) {
      gh.features.events = false;
    }
    return gh;
  }

  const redirect = (res: Response, page: string) => res.redirect(`${getBasePath()}${page}`);
  const flowParam = (flowId?: string) => (flowId ? `&flow=${encodeURIComponent(flowId)}` : '');
  const fail = (res: Response, code: string, flowId?: string) =>
    redirect(res, `/oauth/error?error=${encodeURIComponent(code)}${flowParam(flowId)}`);
  const unauthorized = (res: Response) =>
    res.status(401).json({ error: 'Unauthorized', code: 'UNAUTHORIZED' });

  type MismatchEntry = [string, string, number];

  const readMismatch = (req: Request) => {
    const raw = (req.cookies as Record<string, unknown> | undefined)?.[OAUTH_MISMATCH_COOKIE];
    if (typeof raw !== 'string' || !raw || !deps.env.JWT_SECRET) return null;
    try {
      const claims: unknown = jwt.verify(raw, deps.env.JWT_SECRET, { audience: MISMATCH_AUDIENCE });
      if (!isRecord(claims) || typeof claims.sub !== 'string' || !Array.isArray(claims.entries)) {
        return null;
      }
      if (claims.t !== undefined && typeof claims.t !== 'string') return null;
      const now = Date.now();
      const entries = claims.entries.filter(
        (e): e is MismatchEntry =>
          Array.isArray(e) &&
          typeof e[0] === 'string' &&
          typeof e[1] === 'string' &&
          typeof e[2] === 'number' &&
          e[2] > now,
      );
      return { userId: claims.sub, tenantId: claims.t, entries };
    } catch {
      return null;
    }
  };

  const recordMismatch = (
    req: Request,
    res: Response,
    claims: IntegrationState,
    account: string,
  ) => {
    if (!deps.env.JWT_SECRET) return;
    const prior = readMismatch(req);
    const same =
      prior?.userId === claims.userId && (prior.tenantId ?? null) === (claims.tenantId ?? null);
    const entries = [
      ...(same ? prior.entries.filter(([f]) => f !== claims.flowId) : []),
      [claims.flowId, account, Date.now() + OAUTH_MISMATCH_MAX_AGE] as MismatchEntry,
    ].slice(-MAX_MISMATCH_ENTRIES);
    setOAuthMismatchCookie(
      res,
      jwt.sign(
        { sub: claims.userId, ...(claims.tenantId ? { t: claims.tenantId } : {}), entries },
        deps.env.JWT_SECRET,
        { audience: MISMATCH_AUDIENCE, expiresIn: Math.ceil(OAUTH_MISMATCH_MAX_AGE / 1000) },
      ),
    );
  };

  async function finish(
    req: Request,
    res: Response,
    claims: NonNullable<ReturnType<IntegrationService['verifyState']>>,
    code: string,
  ): Promise<void> {
    try {
      const user = await deps.getUser(claims.userId);
      if (user == null || (user.tenantId ?? null) !== (claims.tenantId ?? null)) {
        fail(res, 'invalid_state', claims.flowId);
        return;
      }
      /** A changed client or host voids flows started before it. */
      const gh = await configFor({ ...user, id: claims.userId });
      if (
        gh == null ||
        gh.host !== claims.host ||
        gh.client !== claims.client ||
        !claims.features.some((feature) => gh.features[feature])
      ) {
        fail(res, 'invalid_state', claims.flowId);
        return;
      }
      await deps.service.complete(claims, code, gh);
      redirect(res, `/oauth/success?serverName=GitHub${flowParam(claims.flowId)}`);
    } catch (caught) {
      if (caught instanceof AccountMismatchError) {
        recordMismatch(req, res, claims, caught.accountId);
        fail(res, caught.code, claims.flowId);
        return;
      }
      logger.warn('[Integrations] Connection callback failed', getSafeErrorMetadata(caught));
      fail(res, 'callback_failed', claims.flowId);
    }
  }

  return {
    async list(req: ServerRequest, res: Response): Promise<void> {
      const userId = req.user?.id;
      if (!userId) return void unauthorized(res);
      try {
        const gh = await configFor(req.user);
        const features = integrationFeatures.filter((f) => gh?.features[f]);
        const providers = gh ? [{ provider: 'github' as const, ...pick(gh), features }] : [];
        const [accounts, notice] = await Promise.all([
          deps.service.list(userId, gh),
          deps.service.noticeId(userId),
        ]);
        const body: TIntegrationList = {
          providers,
          accounts,
          ...(notice && { cleanupFailed: true, cleanupNotice: notice }),
        };
        res.status(200).json(body);
      } catch (error) {
        logger.error('[Integrations] Could not list accounts', getSafeErrorMetadata(error));
        res.status(500).json({ error: 'Failed to list integrations', code: 'LIST_FAILED' });
      }
    },

    async connect(req: ServerRequest, res: Response): Promise<void> {
      const user = req.user;
      if (!user?.id) return void unauthorized(res);
      const features = parseFeatures(req.query.features);
      const accountId = typeof req.query.account === 'string' ? req.query.account : undefined;
      if ((req.params as { provider?: string }).provider !== 'github' || features.length === 0) {
        res.status(400).json({ error: 'Invalid connection request', code: 'INVALID_REQUEST' });
        return;
      }
      try {
        const gh = await configFor(user);
        if (gh == null) {
          res.status(404).json({ error: 'GitHub is not configured', code: 'NOT_CONFIGURED' });
          return;
        }
        const tenantId = getTenantId() ?? user.tenantId;
        const started = await deps.service.authorizationUrl(
          { id: user.id, ...(tenantId ? { tenantId } : {}) },
          gh,
          { features, privateRepos: req.query.private === 'true', accountId },
        );
        if (started == null) {
          res.status(400).json({ error: 'Invalid connection request', code: 'INVALID_REQUEST' });
          return;
        }
        const expiresInSeconds = gh.flowMinutes * 60;
        setOAuthCsrfCookie(
          res,
          started.flowId,
          INTEGRATION_OAUTH_CALLBACK_PATH,
          expiresInSeconds * 1000,
        );
        const body: TIntegrationConnectStart = { ...started, expiresInSeconds };
        res.status(200).json(body);
      } catch (error) {
        logger.error('[Integrations] Could not start a connection', getSafeErrorMetadata(error));
        res.status(500).json({ error: 'Failed to start the connection', code: 'CONNECT_FAILED' });
      }
    },

    async callback(req: Request, res: Response): Promise<void> {
      const { code, state, error } = req.query as Record<string, unknown>;
      if (typeof state !== 'string' || state === '') return fail(res, 'missing_state');
      const claims = deps.service.verifyState(state);
      if (claims == null) return fail(res, 'invalid_state');
      const bound =
        validateOAuthCsrf(req, res, claims.flowId, INTEGRATION_OAUTH_CALLBACK_PATH) ||
        validateOAuthSession(req, claims.userId);
      if (!bound) return fail(res, 'session_required');
      if (typeof error === 'string' && error !== '') {
        return fail(res, normalizeOAuthErrorCode(error) ?? 'callback_failed', claims.flowId);
      }
      if (typeof code !== 'string' || code === '') {
        return fail(res, 'missing_code', claims.flowId);
      }
      /** The flow's tenant comes from the signed state; another tenant's request is refused. */
      const current = getTenantId();
      if (current != null && current !== claims.tenantId) {
        return fail(res, 'invalid_state', claims.flowId);
      }
      if (claims.tenantId && current == null) {
        await tenantStorage.run({ tenantId: claims.tenantId }, () =>
          finish(req, res, claims, code),
        );
        return;
      }
      await finish(req, res, claims, code);
    },

    /** Returns the expected GitHub account name for a recent mismatch, only to its owner. */
    async mismatch(req: Request, res: Response): Promise<void> {
      res.setHeader('Cache-Control', 'no-store');
      const flow = typeof req.query.flow === 'string' ? req.query.flow : '';
      const stored = flow ? readMismatch(req) : null;
      const entry = stored?.entries.find(([f]) => f === flow);
      if (stored == null || entry == null) return void res.status(204).end();
      if (!validateOAuthSession(req, stored.userId)) {
        clearOAuthMismatchCookie(res);
        return void res.status(204).end();
      }
      const current = getTenantId();
      if (current != null && current !== stored.tenantId) return void res.status(204).end();
      const read = async () => {
        const user = await deps.getUser(stored.userId);
        if (user == null || (user.tenantId ?? null) !== (stored.tenantId ?? null)) return null;
        return deps.service.expectedAccount(stored.userId, entry[1]);
      };
      try {
        const expected =
          stored.tenantId && current == null
            ? await tenantStorage.run({ tenantId: stored.tenantId }, read)
            : await read();
        if (!expected) return void res.status(204).end();
        res.status(200).json({ expected });
      } catch (error) {
        logger.warn('[Integrations] Could not read expected account', getSafeErrorMetadata(error));
        res.status(204).end();
      }
    },

    async clearNotice(req: ServerRequest, res: Response): Promise<void> {
      const userId = req.user?.id;
      if (!userId) return void unauthorized(res);
      const id = typeof req.query.id === 'string' && req.query.id ? req.query.id : undefined;
      try {
        const remaining = await deps.service.clearNotice(userId, id);
        if (remaining) {
          res.status(200).json({ cleanupFailed: true, cleanupNotice: remaining });
          return;
        }
        res.status(204).end();
      } catch (error) {
        logger.error('[Integrations] Could not clear notice', getSafeErrorMetadata(error));
        res.status(500).json({ error: 'Failed to clear notice', code: 'CLEAR_NOTICE_FAILED' });
      }
    },

    async setDefault(req: ServerRequest, res: Response): Promise<void> {
      const userId = req.user?.id;
      if (!userId) return void unauthorized(res);
      const feature = (req.body as { feature?: unknown } | undefined)?.feature;
      if (!isFeature(feature)) {
        res.status(400).json({ error: 'Invalid feature', code: 'INVALID_REQUEST' });
        return;
      }
      try {
        const result = await deps.service.setDefault(userId, idOf(req), feature);
        if (!result.ok) {
          res.status(404).json({ error: 'Account not found', code: 'NOT_FOUND' });
          return;
        }
        res.status(200).json(result.value);
      } catch (error) {
        logger.error('[Integrations] Could not set a default', getSafeErrorMetadata(error));
        res.status(500).json({ error: 'Failed to set the default', code: 'DEFAULT_FAILED' });
      }
    },

    /** Not gated on the configuration: an account made under a changed client must still go. */
    async disconnect(req: ServerRequest, res: Response): Promise<void> {
      const userId = req.user?.id;
      if (!userId) return void unauthorized(res);
      try {
        const result = deps.onDisconnect
          ? await deps.onDisconnect(userId, idOf(req))
          : await deps.service.disconnect(
              userId,
              idOf(req),
              await configFor(req.user).catch(() => null),
            );
        if (result == null) {
          res.status(404).json({ error: 'Account not found', code: 'NOT_FOUND' });
          return;
        }
        const body: TIntegrationDisconnect = result;
        res.status(body.pending ? 202 : 200).json(body);
      } catch (error) {
        logger.error('[Integrations] Could not disconnect', getSafeErrorMetadata(error));
        res.status(500).json({ error: 'Failed to disconnect', code: 'DISCONNECT_FAILED' });
      }
    },
  };
}

type ServiceDeps = {
  accounts: IntegrationAccounts;
  store: PullRequestOAuthStore;
  fetchFn: PullRequestFetch;
  env: Env;
};

/**
 * The deployment's integration service. `JWT_SECRET` signs the state of a sign-in; without it, as
 * in a process that only executes runs, connected accounts are still read.
 */
export function createIntegrationServiceFromEnv(deps: ServiceDeps): IntegrationService {
  return createIntegrationService({
    accounts: deps.accounts,
    store: deps.store,
    fetchFn: deps.fetchFn,
    secret: deps.env.JWT_SECRET,
    redirectUri: getOAuthCallbackUrl(
      deps.env.DOMAIN_SERVER || 'http://localhost:3080',
      INTEGRATION_OAUTH_CALLBACK_PATH,
    ),
  });
}

/** Mounted under `/api/integrations` (callback URL `/api/integrations/oauth/callback`); without
 *  `JWT_SECRET` no route is registered. */
export function createIntegrationRouter(deps: {
  service: IntegrationService;
  env: Env;
  getAppConfig: (options: GetAppConfigOptions) => Promise<AppConfig>;
  getUserById: (
    userId: string,
    fields: string,
  ) => Promise<{ role?: string; tenantId?: string; idOnTheSource?: string | null } | null>;
  requireJwtAuth: RequestHandler;
  markNavigation: RequestHandler;
  callbackLimiter: RequestHandler;
  onDisconnect?: (userId: string, accountId: string) => Promise<TIntegrationDisconnect | null>;
}): Router {
  const router = express.Router();
  const { service } = deps;
  if (!deps.env.JWT_SECRET) return router;
  const handlers = createIntegrationHandlers({
    service,
    getAppConfig: deps.getAppConfig,
    getUser: async (userId) => {
      const user = await deps.getUserById(userId, 'role tenantId idOnTheSource');
      if (user == null) return null;
      return {
        id: userId,
        ...(user.role != null ? { role: user.role } : {}),
        ...(user.tenantId != null ? { tenantId: user.tenantId } : {}),
        ...(user.idOnTheSource !== undefined ? { idOnTheSource: user.idOnTheSource } : {}),
      };
    },
    env: deps.env,
    ...(deps.onDisconnect != null && { onDisconnect: deps.onDisconnect }),
  });
  const authed = (handler: (req: ServerRequest, res: Response) => Promise<void>) =>
    handler as unknown as RequestHandler;
  const termsGate = createTermsRouteGate({ getAppConfig: deps.getAppConfig });
  router.get('/oauth/callback', deps.markNavigation, deps.callbackLimiter, handlers.callback);
  /** Signed HttpOnly mismatch + session cookies turn away all other requests before any DB read. */
  router.get('/oauth/mismatch', handlers.mismatch);
  router.get('/', deps.requireJwtAuth, authed(handlers.list));
  router.delete('/notice', deps.requireJwtAuth, authed(handlers.clearNotice));
  router.get(
    '/:provider/connect',
    deps.requireJwtAuth,
    termsGate,
    setOAuthSession,
    authed(handlers.connect),
  );
  router.put('/accounts/:id/default', deps.requireJwtAuth, authed(handlers.setDefault));
  router.delete('/accounts/:id', deps.requireJwtAuth, authed(handlers.disconnect));
  return router;
}

import { z } from 'zod';
import jwt from 'jsonwebtoken';
import { randomBytes } from 'node:crypto';
import { getTenantId, tenantStorage } from '@librechat/data-schemas';
import {
  channelSnowflakeSchema,
  configureDiscordApplicationSchema,
  tenantIdSchema,
} from 'librechat-data-provider';
import type { DiscordBrowserSession, DiscordBrowserSessionStorage } from '@librechat/data-schemas';
import type { Request, Response, RequestHandler } from 'express';
import type { DiscordManagementService, DiscordManagementPrincipal } from './service';
import type { SafeErrorMetadata } from '~/utils/errors';
import {
  setOAuthCsrfCookie,
  validateOAuthCsrf,
  validateOAuthSession,
  shouldUseSecureCookie,
  REFRESH_TOKEN_COOKIE,
  OAUTH_CSRF_COOKIE,
} from '~/oauth/csrf';
import { getOAuthCallbackUrl } from '~/oauth/url';
import { slackPublicURL } from '../workspaces';
import { diagnose } from './diagnostics';
import { digest } from './service';

export const DISCORD_MANAGEMENT_PATH = '/api/channels/discord';
export const DISCORD_CALLBACK_PATH: string = `${DISCORD_MANAGEMENT_PATH}/oauth/callback`;
export const DISCORD_FLOW_COOKIE = 'discord_oauth';
const identifier = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[\w-]+$/);
const flowId = z.string().regex(/^[a-f\d]{64}$/);
const principalSchema = z.object({ id: z.string().min(1), tenantId: tenantIdSchema.nullish() });
const claimsSchema = z.object({
  applicationId: channelSnowflakeSchema,
  installationId: identifier.optional(),
  userId: z.string().regex(/^[a-f\d]{24}$/i),
  sessionId: z.string().regex(/^(?:[a-f\d]{24}|openid:[a-f\d]{64})$/i),
  tenantId: tenantIdSchema.optional(),
  nonce: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  flowId,
});
const openidSession = z.object({
  sessionID: z.string().min(1),
  session: z.object({
    openidTokens: z.object({
      appUserId: z.string().min(1),
      tenantId: tenantIdSchema.nullish(),
      openidSubject: z.string().min(1),
      openidIssuer: z.string().min(1),
      expiresAt: z.number(),
    }),
  }),
});
export function readOpenID(req: Request): DiscordBrowserSession | null {
  const parsed = openidSession.safeParse(req);
  if (!parsed.success) return null;
  const {
    sessionID,
    session: { openidTokens: identity },
  } = parsed.data;
  if (identity.expiresAt <= Date.now()) return null;
  return {
    userId: identity.appUserId,
    tenantId: identity.tenantId || undefined,
    sessionId:
      'openid:' +
      digest(JSON.stringify([sessionID, identity.openidIssuer, identity.openidSubject])),
    expiresAtMs: identity.expiresAt,
  };
}
const callbackSchema = z.object({
  state: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  code: z.string().max(2048).optional(),
  error: z.string().max(256).optional(),
  iss: z.string().max(256).optional(),
});
const issuer = 'librechat:discord:oauth';
const audience = 'discord-installation';

/** Cookie paths follow the public proxy prefix, with secure behavior shared with existing OAuth cookies. */
function clearDiscordOAuthCookies(res: Response, publicBaseUrl: string, id: string): void {
  res.clearCookie(DISCORD_FLOW_COOKIE + id, {
    path: new URL(getOAuthCallbackUrl(publicBaseUrl, DISCORD_MANAGEMENT_PATH)).pathname,
  });
  res.clearCookie(OAUTH_CSRF_COOKIE + id, {
    path: new URL(getOAuthCallbackUrl(publicBaseUrl, DISCORD_CALLBACK_PATH)).pathname,
  });
}

export interface DiscordManagementHandlers {
  agentBindings: RequestHandler;
  applications: RequestHandler;
  guilds: RequestHandler;
  binding: RequestHandler;
  bind: RequestHandler;
  unbind: RequestHandler;
  disconnect: RequestHandler;
  remove: RequestHandler;
  configure: RequestHandler;
  commands: RequestHandler;
  connect: RequestHandler;
  cancel: RequestHandler;
  callback: RequestHandler;
}

/** JWT and same-origin middleware own browser authentication; callbacks restore only verified cookie scope. */
export function createDiscordManagementHandlers(deps: {
  service: DiscordManagementService;
  flowLifetimeMs: number;
  browserSessions: DiscordBrowserSessionStorage;
  sessionSecret: string;
  publicBaseUrl: string;
  clientBaseUrl: string;
  /** Defaults to true; only cleanup handlers that never start OAuth may skip it. */
  requireTrustedUrls?: boolean;
  /** Finishes a callback that belongs to an account-link proof; false when the state is not one. */
  link?: (req: Request, res: Response) => Promise<boolean>;
  logError: (metadata: SafeErrorMetadata) => void;
}): DiscordManagementHandlers {
  if (!deps.sessionSecret) throw new TypeError('Discord OAuth requires a session signing secret');
  const cookiePath = new URL(getOAuthCallbackUrl(deps.publicBaseUrl, DISCORD_MANAGEMENT_PATH))
    .pathname;
  if (deps.requireTrustedUrls !== false) {
    slackPublicURL(deps.publicBaseUrl);
    slackPublicURL(deps.clientBaseUrl);
  }
  function claims(req: Request, id: string): z.infer<typeof claimsSchema> | null {
    const token = req.cookies?.[DISCORD_FLOW_COOKIE + id];
    if (typeof token !== 'string') return null;
    try {
      const decoded = jwt.verify(token, deps.sessionSecret, {
        algorithms: ['HS256'],
        issuer,
        audience,
      });
      const parsed = claimsSchema.safeParse(decoded);
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }
  function send<T>(
    res: Response,
    result: { ok: true; value: T } | { ok: false; error: { code: string } },
    success = 200,
  ): void {
    if (result.ok) {
      res.status(success).json(result.value);
      return;
    }
    const code = result.error.code;
    const statuses: Readonly<Record<string, number>> = {
      forbidden: 403,
      not_configured: 404,
      invalid_input: 400,
      invalid_state: 400,
      unavailable: 503,
      provider_unavailable: 503,
      timeout: 503,
      rate_limited: 429,
    };
    if (code === 'outgoing_share_required') {
      res.status(403).json({
        ok: false,
        error: {
          code,
          message:
            'Ask the current agent’s owner to unbind this destination, or unbind it from that agent first.',
        },
      });
      return;
    }
    const status = statuses[code] ?? 409;
    res.status(status).json(result);
  }
  const browser =
    (
      action: (req: Request, res: Response, principal: DiscordManagementPrincipal) => Promise<void>,
    ): RequestHandler =>
    async (req, res) => {
      res.set('Cache-Control', 'no-store');
      const parsed = principalSchema.safeParse(req.user);
      if (!parsed.success) {
        res.sendStatus(401);
        return;
      }
      const principal = { id: parsed.data.id, tenantId: parsed.data.tenantId || undefined };
      if ((getTenantId() || undefined) !== principal.tenantId) {
        res.sendStatus(403);
        return;
      }
      try {
        await action(req, res, principal);
      } catch (error) {
        deps.logError(diagnose(error));
        res.status(503).json({ ok: false, error: { code: 'unavailable' } });
      }
    };
  const target = z
    .object({ installationId: z.uuid(), externalChannelId: channelSnowflakeSchema })
    .strict();
  const change = target.extend({
    applicationRevision: z.uuid(),
    installationRevision: z.uuid(),
    expectedRevision: z.uuid().optional(),
  });
  const agent = z.string().regex(/^[\w-]{1,128}$/);
  function binding(action: 'binding' | 'bind' | 'unbind') {
    return browser(async (req, res, principal) => {
      const id = agent.safeParse(req.params.agentId);
      if (!id.success) return void res.sendStatus(400);
      if (action === 'binding') {
        const input = target.extend({ inspect: z.literal('true').optional() }).safeParse(req.query);
        if (!input.success) return void res.sendStatus(400);
        return send(
          res,
          await deps.service.binding(principal, id.data, input.data, input.data.inspect === 'true'),
        );
      }
      const input = change.safeParse(req.body);
      if (!input.success || (action === 'unbind' && !input.data.expectedRevision))
        return void res.sendStatus(400);
      send(
        res,
        await deps.service.changeBinding(principal, id.data, input.data, action === 'unbind'),
      );
    });
  }
  return {
    agentBindings: browser(async (req, res, principal) => {
      const id = agent.safeParse(req.params.agentId);
      const query = z
        .object({
          cursor: z
            .string()
            .regex(/^[a-f0-9]{24}$/)
            .optional(),
        })
        .strict()
        .safeParse(req.query);
      if (!id.success || !query.success) return void res.sendStatus(400);
      send(res, await deps.service.agentBindings(principal, id.data, query.data.cursor));
    }),
    binding: binding('binding'),
    bind: binding('bind'),
    unbind: binding('unbind'),
    applications: browser(async (req, res, principal) => {
      const query = z
        .object({ cursor: channelSnowflakeSchema.optional() })
        .strict()
        .safeParse(req.query);
      if (!query.success) {
        res.sendStatus(400);
        return;
      }
      const result = await deps.service.applications(principal, query.data.cursor);
      if (!result.ok) {
        send(res, result);
        return;
      }
      res.json({
        ...result.value,
        setup: { oauthCallbackUrl: getOAuthCallbackUrl(deps.publicBaseUrl, DISCORD_CALLBACK_PATH) },
      });
    }),
    guilds: browser(async (req, res, principal) => {
      const query = z.object({ cursor: z.uuid().optional() }).strict().safeParse(req.query);
      if (!query.success) {
        res.sendStatus(400);
        return;
      }
      send(res, await deps.service.guilds(principal, query.data.cursor));
    }),
    disconnect: browser(async (req, res, principal) => {
      const id = z.uuid().safeParse(req.params.installationId);
      const body = z.object({ revision: z.uuid() }).strict().safeParse(req.body);
      if (!id.success || !body.success) {
        res.sendStatus(400);
        return;
      }
      send(res, await deps.service.disconnect(principal, id.data, body.data.revision));
    }),
    commands: browser(async (req, res, principal) => {
      const app = channelSnowflakeSchema.safeParse(req.params.applicationId);
      const write = req.method === 'POST';
      const input = z.strictObject({ revision: z.uuid() }).safeParse(write ? req.body : req.query);
      if (!input.success || !app.success) return void res.sendStatus(400);
      send(res, await deps.service.commands(principal, app.data, input.data.revision, write));
    }),
    remove: browser(async (req, res, principal) => {
      const app = channelSnowflakeSchema.safeParse(req.params.applicationId);
      const body = z.strictObject({ revision: z.uuid() }).safeParse(req.body);
      if (!app.success || !body.success) return void res.sendStatus(400);
      send(res, await deps.service.remove(principal, app.data, body.data.revision));
    }),
    configure: browser(async (req, res, principal) => {
      const input = configureDiscordApplicationSchema.safeParse(req.body);
      if (!input.success) {
        res.sendStatus(400);
        return;
      }
      send(res, await deps.service.configure(principal, input.data));
    }),
    connect: browser(async (req, res, principal) => {
      const input = z
        .object({
          applicationId: channelSnowflakeSchema,
          installationId: identifier.optional(),
          returning: principalSchema.optional(),
        })
        .strict()
        .safeParse(req.body);
      if (!input.success) {
        res.sendStatus(400);
        return;
      }
      const openid = req.cookies?.token_provider === 'openid';
      const returning = input.data.returning;
      if (
        returning &&
        (!openid ||
          returning.id !== principal.id ||
          (returning.tenantId || undefined) !== principal.tenantId)
      ) {
        res.status(403).json({ ok: false, error: { code: 'identity_changed' } });
        return;
      }
      const refreshToken = req.cookies?.[REFRESH_TOKEN_COOKIE];
      const session = openid
        ? readOpenID(req)
        : await deps.browserSessions.read({
            userId: principal.id,
            refreshToken: typeof refreshToken === 'string' ? refreshToken : undefined,
          });
      if (!session) {
        if (openid) {
          res.status(409).json({
            ok: false,
            error: {
              code: 'reauthenticate',
              lifetimeMs: deps.flowLifetimeMs,
            },
          });
        } else res.sendStatus(401);
        return;
      }
      if (session.userId !== principal.id || session.tenantId !== principal.tenantId) {
        if (returning) res.status(403).json({ ok: false, error: { code: 'identity_changed' } });
        else res.sendStatus(403);
        return;
      }
      const nonce = randomBytes(32).toString('base64url');
      const result = await deps.service.start(principal, input.data, nonce);
      if (!result.ok) {
        send(res, result);
        return;
      }
      const lifetimeMs = Math.min(
        result.value.expiresInSeconds * 1000,
        session.expiresAtMs - Date.now(),
      );
      if (lifetimeMs <= 0) {
        await deps.service.cancel(principal, result.value.flowId, nonce);
        res.sendStatus(401);
        return;
      }
      const token = jwt.sign(
        {
          userId: principal.id,
          tenantId: principal.tenantId,
          sessionId: session.sessionId,
          nonce,
          flowId: result.value.flowId,
          applicationId: input.data.applicationId,
          installationId: input.data.installationId,
        },
        deps.sessionSecret,
        { algorithm: 'HS256', issuer, audience, expiresIn: Math.ceil(lifetimeMs / 1000) },
      );
      res.cookie(DISCORD_FLOW_COOKIE + result.value.flowId, token, {
        httpOnly: true,
        secure: shouldUseSecureCookie(),
        sameSite: 'lax',
        maxAge: lifetimeMs,
        path: cookiePath,
      });
      setOAuthCsrfCookie(
        res,
        result.value.flowId,
        DISCORD_CALLBACK_PATH,
        lifetimeMs,
        OAUTH_CSRF_COOKIE + result.value.flowId,
      );
      send(res, result);
    }),
    cancel: browser(async (req, res, principal) => {
      const parsed = flowId.safeParse(req.params.flowId);
      const current = parsed.success ? claims(req, parsed.data) : null;
      if (
        !parsed.success ||
        !current ||
        current.userId !== principal.id ||
        current.tenantId !== principal.tenantId ||
        current.flowId !== parsed.data
      ) {
        res.sendStatus(400);
        return;
      }
      const result = await deps.service.cancel(principal, parsed.data, current.nonce);
      clearDiscordOAuthCookies(res, deps.publicBaseUrl, current.flowId);
      send(res, result);
    }),
    callback: (async (req, res) => {
      res.set('Cache-Control', 'no-store');
      let destination:
        | { applicationId: string; installationId?: string; flowId: string }
        | undefined;
      const landing = (success: boolean, code?: string, installationId?: string) => {
        const url = slackPublicURL(
          getOAuthCallbackUrl(deps.clientBaseUrl, '/channels/discord/result'),
        );
        if (destination) {
          url.searchParams.set('applicationId', destination.applicationId);
          const installation = installationId ?? destination.installationId;
          if (installation) url.searchParams.set('installationId', installation);
          /* Tells the tab that started this flow apart from another connecting the same bot. A
             call that did not win the flow names none, so it cannot settle the dialog that waits
             for the one that did. */
          if (code !== 'invalid_state') url.searchParams.set('flowId', destination.flowId);
        }
        if (success) url.searchParams.set('result', 'connected');
        else url.searchParams.set('error', 'discord_' + (code ?? 'unavailable'));
        return url.toString();
      };
      const fail = (code: string) => {
        res.redirect(landing(false, code));
      };
      try {
        if (await deps.link?.(req, res)) return;
        const input = callbackSchema.safeParse(req.query);
        const current = input.success ? claims(req, digest(input.data.state)) : null;
        if (!input.success || !current) {
          fail('invalid_state');
          return;
        }
        const tenantId = getTenantId() || undefined;
        const authenticated = principalSchema.safeParse(req.user);
        if (
          (tenantId && tenantId !== current.tenantId) ||
          (authenticated.success &&
            (authenticated.data.id !== current.userId ||
              (authenticated.data.tenantId || undefined) !== current.tenantId))
        ) {
          fail('invalid_state');
          return;
        }
        if (
          digest(input.data.state) !== current.flowId ||
          !validateOAuthSession(req, current.userId) ||
          !validateOAuthCsrf(
            req,
            res,
            current.flowId,
            DISCORD_CALLBACK_PATH,
            OAUTH_CSRF_COOKIE + current.flowId,
          )
        ) {
          fail('invalid_state');
          return;
        }
        destination = {
          applicationId: current.applicationId,
          installationId: current.installationId,
          flowId: current.flowId,
        };
        clearDiscordOAuthCookies(res, deps.publicBaseUrl, current.flowId);
        const result = await tenantStorage.run({ tenantId: current.tenantId }, async () => {
          const session = current.sessionId.startsWith('openid:')
            ? readOpenID(req)
            : await deps.browserSessions.read({
                userId: current.userId,
                sessionId: current.sessionId,
              });
          if (
            !session ||
            session.userId !== current.userId ||
            session.tenantId !== current.tenantId ||
            session.sessionId !== current.sessionId
          )
            return { ok: false, error: { code: 'invalid_state' } } as const;
          return deps.service.finish(
            { id: current.userId, tenantId: current.tenantId },
            {
              state: input.data.state,
              code: input.data.error ? '' : (input.data.code ?? ''),
              issuer: input.data.iss ?? '',
            },
            current.nonce,
          );
        });
        if (!result.ok) {
          /* Cancelling in Discord sends no code, so the exchange refuses the input or, without
             an issuer, the grant. Say what happened instead. */
          const cancelled =
            input.data.error === 'access_denied' &&
            (result.error.code === 'invalid_input' || result.error.code === 'invalid_grant');
          res.redirect(landing(false, cancelled ? 'access_denied' : result.error.code));
          return;
        }
        res.redirect(landing(true, undefined, result.value.installationId));
      } catch (error) {
        deps.logError(diagnose(error));
        fail('unavailable');
      }
    }) as RequestHandler,
  };
}

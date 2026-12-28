import { z } from 'zod';
import { createHash } from 'node:crypto';
import { channelConfigSchema } from 'librechat-data-provider';
import { getTenantId, tenantStorage } from '@librechat/data-schemas';
import type { ChannelIdentityResult, DiscordConsentPreview } from 'librechat-data-provider';
import type { AppConfig, DiscordBrowserSessionStorage } from '@librechat/data-schemas';
import type { Request, Response } from 'express';
import type { GetAppConfigOptions } from '~/app/service';
import type { SafeErrorMetadata } from '~/utils/errors';
import type { DiscordKeyring } from './keys';
import { createOAuthBrowserBinding, oauthBrowserClaimsSchema } from '~/oauth/browser';
import { createDiscordBrowserConsent, createDiscordConsentScope } from './browser';
import { DISCORD_CALLBACK_PATH, DISCORD_MANAGEMENT_PATH } from './http';
import { createDiscordManagementSettingsReader } from './runtime';
import { createDiscordComponents } from './component';
import { getOAuthCallbackUrl } from '~/oauth/url';
import { createDiscordLinkProof } from './proof';
import { slackPublicURL } from '../workspaces';
import { isDiscordLinkState } from './states';
import { diagnose } from './diagnostics';

export const DISCORD_LINK_COOKIE = 'discord_link';
const issuer = 'librechat:discord:oauth';
const audience = 'discord-link';
const secret = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const claimsSchema = oauthBrowserClaimsSchema.extend({ nonce: secret, verifier: secret });
const callbackSchema = z.object({
  state: secret,
  code: z.string().max(2048).optional(),
  error: z.string().max(256).optional(),
  iss: z.string().max(256).optional(),
});
const digest = (value: string) => createHash('sha256').update(value).digest('hex');

type Actor = { userId: string; name?: string | null };

/**
 * HTTP edge of the account-link identity proof. Accepting a ticket binds the proof to this
 * browser: a signed, httpOnly cookie carries the PKCE verifier and nonce, and the callback
 * requires that cookie, the CSRF cookie, the same signed-in user and the same browser session.
 */
export function createDiscordLinkHandlers(deps: {
  browser: ReturnType<typeof createDiscordBrowserConsent>;
  proof: ReturnType<typeof createDiscordLinkProof>;
  readSettings: ReturnType<typeof createDiscordManagementSettingsReader>;
  browserSessions: DiscordBrowserSessionStorage;
  sessionSecret: string;
  publicBaseUrl: string;
  clientBaseUrl: string;
  logError: (metadata: SafeErrorMetadata) => void;
}): {
  accept: (
    req: Request,
    res: Response,
    actor: Actor,
    token: string,
    revision: string,
  ) => Promise<ChannelIdentityResult<DiscordConsentPreview>>;
  callback: (req: Request, res: Response) => Promise<boolean>;
} {
  if (!deps.sessionSecret) throw new TypeError('Discord linking requires a session signing secret');
  const binding = createOAuthBrowserBinding({
    cookie: DISCORD_LINK_COOKIE,
    issuer,
    audience,
    schema: claimsSchema,
    cookiePath: new URL(getOAuthCallbackUrl(deps.publicBaseUrl, DISCORD_MANAGEMENT_PATH)).pathname,
    callbackPath: DISCORD_CALLBACK_PATH,
    sessionSecret: deps.sessionSecret,
    browserSessions: deps.browserSessions,
  });
  function landing(result: 'linked' | string): string {
    const url = slackPublicURL(getOAuthCallbackUrl(deps.clientBaseUrl, '/channels/link/result'));
    url.searchParams.set('provider', 'discord');
    if (result === 'linked') url.searchParams.set('result', 'linked');
    else url.searchParams.set('error', result);
    return url.toString();
  }
  return {
    async accept(req, res, actor, token, revision) {
      const tenantId = getTenantId() || undefined;
      // Modal mode proves the Discord account inside Discord: no browser redirect to bind.
      if ((await deps.readSettings()).linking.mode === 'modal_pin') {
        const approved = await deps.browser.accept(actor, token, revision);
        return approved.ok ? { ok: true, value: approved.value.view } : approved;
      }
      // The row stays pending when this browser cannot be bound to a session yet.
      const bound = await binding.session(req, actor.userId);
      if (!bound || bound.userId !== actor.userId || bound.tenantId !== tenantId)
        return { ok: false, error: { code: 'reauthenticate' } };
      const accepted = await deps.browser.accept(actor, token, revision);
      if (!accepted.ok) return accepted;
      const { view, ticketHash, applicationId } = accepted.value;
      const started = await deps.proof.start({
        userId: actor.userId,
        sessionId: bound.sessionId,
        applicationId,
        ticketHash,
        revision: view.revision,
        expiresAtMs: Math.min(view.expiresAtMs, bound.expiresAtMs),
      });
      if (!started.ok) return { ok: false, error: { code: 'unavailable' } };
      const { url, flowId, nonce, verifier, lifetimeMs } = started.value;
      binding.issue(
        res,
        { userId: actor.userId, tenantId, sessionId: bound.sessionId, nonce, verifier, flowId },
        lifetimeMs,
      );
      return { ok: true, value: { ...view, nextStep: 'oauth_redirect', redirectUrl: url } };
    },
    async callback(req, res) {
      const input = callbackSchema.safeParse(req.query);
      if (!input.success) return false;
      const fail = (code: string) => {
        res.redirect(landing(code));
        return true;
      };
      const current = binding.read(req, digest(input.data.state));
      // A link state without its cookie (expired, another browser, a reload) still lands on the
      // link result page; any other state belongs to guild install.
      if (!current) return isDiscordLinkState(input.data.state) && fail('invalid_state');
      try {
        binding.clear(res, current.flowId);
        if (!binding.owns(req, res, current)) return fail('invalid_state');
        const result = await tenantStorage.run({ tenantId: current.tenantId }, async () => {
          if (!(await binding.live(req, current)))
            return { ok: false, error: { code: 'invalid_state' } } as const;
          return deps.proof.finish({
            userId: current.userId,
            sessionId: current.sessionId,
            state: input.data.state,
            nonce: current.nonce,
            verifier: current.verifier,
            code: input.data.error ? '' : (input.data.code ?? ''),
            issuer: input.data.iss ?? '',
          });
        });
        return fail(result.ok ? 'linked' : result.error.code);
      } catch (error) {
        deps.logError(diagnose(error));
        return fail('unavailable');
      }
    },
  };
}

type Scope = Parameters<typeof createDiscordConsentScope>[0];
type Proof = Parameters<typeof createDiscordLinkProof>[0];

/** Composes the browser consent, the identity proof and their HTTP edge from host dependencies. */
export function createDiscordLinkRuntime(
  deps: Scope &
    Pick<Proof, 'proofs' | 'applications' | 'provider'> & {
      keys: Pick<DiscordKeyring, 'open' | 'mac' | 'macs' | 'verify'>;
      consent: Parameters<typeof createDiscordBrowserConsent>[0]['consent'] & Proof['consent'];
      readAppConfig: (options?: GetAppConfigOptions) => Promise<Pick<AppConfig, 'endpoints'>>;
      browserSessions: DiscordBrowserSessionStorage;
      sessionSecret: string;
      publicBaseUrl?: string;
      clientBaseUrl?: string;
      logger: { error: (message: string, metadata: SafeErrorMetadata) => void };
    },
): ReturnType<typeof createDiscordLinkHandlers> & {
  preview: ReturnType<typeof createDiscordBrowserConsent>['preview'];
} {
  const readSettings = createDiscordManagementSettingsReader(deps);
  const scope = createDiscordConsentScope(deps);
  const browser = createDiscordBrowserConsent({
    consent: deps.consent,
    scope,
    readSettings,
    pin: createDiscordComponents(deps.keys).pin,
  });
  const publicBaseUrl = deps.publicBaseUrl || 'http://localhost:3080';
  const handlers = createDiscordLinkHandlers({
    browser,
    readSettings,
    proof: createDiscordLinkProof({
      ...deps,
      scope,
      readSettings,
      linkLifetimeMs: async () => {
        const config = await deps.readAppConfig({ baseOnly: true, failClosed: true });
        return channelConfigSchema.parse(config.endpoints?.agents?.channels ?? {}).linkLifetimeMs;
      },
    }),
    browserSessions: deps.browserSessions,
    sessionSecret: deps.sessionSecret,
    publicBaseUrl,
    clientBaseUrl: deps.clientBaseUrl || publicBaseUrl,
    logError: (metadata) => deps.logger.error('[DiscordLink] Operation failed', metadata),
  });
  return { ...handlers, preview: browser.preview };
}

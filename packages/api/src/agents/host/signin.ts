import { z } from 'zod';
import { logger } from '@librechat/data-schemas';
import { exhibitsConfigSchema } from 'librechat-data-provider';
import type { AppConfig, IUser } from '@librechat/data-schemas';
import type { Router } from 'express';
import type { OboTokenResolver, OboTrustChecker } from '~/mcp/oauth/obo';
import type { BackgroundSignInTokens } from '~/auth/background/service';
import type { RemoteTokenSource } from '~/auth/background/http';
import type { LimitedExchange } from '~/mcp/oauth/exchange';
import type { ExchangeTarget } from '~/mcp/oauth/request';
import type { Admitted, RunAnswers } from './question';
import type { ParsedServerConfig } from '~/mcp/types';
import type { RunSignIn, RunTicket } from './ticket';
import type { createPersonTokens } from './person';
import type { RunHostSettings } from './settings';
import type { TicketLedger } from './ledger';
import { createRunAsker, RunRefusal, runQuestion } from './question';
import { createAuthIdentityContext } from '~/utils/identity';
import { getExchangeTarget } from '~/mcp/oauth/request';
import { forwardsIdToken } from '~/middleware/openid';
import { DEFAULT_GRAPH_SCOPES } from '~/utils/oidc';
import { getOpenIDCredential } from '~/mcp/utils';
import { detachOnAbort } from '~/utils/promises';
import { digestToken } from './ticket';

/** Where the web process answers a run that needs a token of its user. */
export const RUN_SIGN_IN_PATHS = {
  token: '/api/agents/host/token',
  exchange: '/api/agents/host/exchange',
} as const;

const tokenRequest = runQuestion.extend({
  /** The token the run got last. It is only compared, and replaced early when `renew` is set. */
  issued: z.string().optional(),
  renew: z.boolean().optional(),
});
const exchangeRequest = runQuestion.extend({
  /** The MCP server the token is for; Microsoft Graph without one. */
  server: z.string().min(1).optional(),
  fresh: z.boolean().optional(),
  /** For an artifact, which leaves a refused exchange alone for as long as a page of it does. */
  limited: z.boolean().optional(),
  /** The token an API caller sent. For every other run the web process has its own. */
  assertion: z.string().optional(),
});

const tokensSchema: z.ZodType<BackgroundSignInTokens> = z.object({
  access_token: z.string().min(1),
  id_token: z.string().optional(),
  expires_at: z.number().optional(),
});
/** A token for the service it was exchanged for. */
export interface ExchangedToken {
  access_token: string;
  expires_in?: number;
  expires_at?: number;
}

const exchangedSchema: z.ZodType<ExchangedToken> = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().optional(),
  expires_at: z.number().optional(),
});
export interface RunSignInClient {
  /** The user's current tokens, or `null` when this run does not carry any. */
  token: (input: {
    issued?: string;
    renew?: boolean;
    signal?: AbortSignal;
  }) => Promise<BackgroundSignInTokens | null>;
  exchange: (input: {
    server?: string;
    fresh?: boolean;
    limited?: boolean;
    assertion?: string;
  }) => Promise<ExchangedToken>;
  /** The tokens of one run, for its requests to keep: it knows which token the run got last. */
  source: () => RemoteTokenSource;
}

export function createRunSignInClient(
  settings: Pick<RunHostSettings, 'web' | 'tokenTimeoutMs'>,
): RunSignInClient {
  const ask = createRunAsker(settings);
  const token: RunSignInClient['token'] = async ({ signal, ...question }) =>
    tokensSchema.nullable().parse(await ask(RUN_SIGN_IN_PATHS.token, question, signal));

  return {
    token,
    source: () => {
      let issued: string | undefined;
      let next = 0;
      let recorded = 0;
      let renewal: ReturnType<RunSignInClient['token']> | undefined;
      const read = async (question: { renew?: boolean; signal?: AbortSignal }) => {
        const turn = ++next;
        const tokens = await token({ issued, ...question });
        if (tokens?.access_token && turn >= recorded) {
          recorded = turn;
          issued = tokens.access_token;
        }
        return tokens;
      };
      return ({ forceRefresh, signal } = {}) => {
        if (!forceRefresh) {
          if (!renewal) return read({ signal });
          return detachOnAbort(renewal, signal).catch(() => {
            signal?.throwIfAborted();
            return read({ signal });
          });
        }
        /**
         * The web process renews a user's tokens at most once a minute, so calls that were
         * refused together wait for one renewal. Stopping one of them does not end it.
         */
        renewal ??= read({ renew: true }).finally(() => {
          renewal = undefined;
        });
        return detachOnAbort(renewal, signal);
      };
    },
    exchange: async (question) =>
      exchangedSchema.parse(await ask(RUN_SIGN_IN_PATHS.exchange, question)),
  };
}

export interface RunSignInSwitch {
  /** Called once by the run process, before it accepts a run. */
  use: (client: RunSignInClient) => void;
  /** Undefined in a process that signs people in itself. */
  client: () => RunSignInClient | undefined;
  /** The same exchange, asked of the web process where this process has no login client. */
  exchangeVia: (local: OboTokenResolver) => OboTokenResolver;
  /** For live artifacts. What was refused is remembered where the provider is asked. */
  limitedVia: (local: LimitedExchange) => LimitedExchange;
}

/** Which process answers for the tokens of signed-in people: this one, or the web process. */
export function createRunSignInSwitch(): RunSignInSwitch {
  let remote: RunSignInClient | undefined;
  return {
    use: (client) => {
      remote = client;
    },
    client: () => remote,
    exchangeVia:
      (local) =>
      (user, assertion, target, fromCache = true, identityContext, server) =>
        remote
          ? remote.exchange({ assertion, server, fresh: !fromCache })
          : local(user, assertion, target, fromCache, identityContext, server),
    limitedVia: (local) => (retrySeconds) => {
      const exchange = local(retrySeconds);
      return (user, assertion, target, fromCache = true, identityContext, server) =>
        remote
          ? remote.exchange({ assertion, server, fresh: !fromCache, limited: true })
          : exchange(user, assertion, target, fromCache, identityContext, server);
    },
  };
}

export interface RunSignInDependencies {
  tickets: Pick<TicketLedger, 'claimRenewal'>;
  /** The current tokens of the person who sent a chat turn. */
  readPerson: ReturnType<typeof createPersonTokens>;
  /** What this user's runs are configured with. */
  getConfig: (user: IUser) => Promise<Pick<AppConfig, 'endpoints' | 'exhibits'>>;
  /** The stored sign-in of a run that is allowed to carry it, else `null`. */
  issue: (
    signIn: Exclude<RunSignIn, { kind: 'caller' | 'person' }>,
    user: IUser,
    options: { issued?: string; renew?: boolean },
  ) => Promise<BackgroundSignInTokens | null>;
  exchange: OboTokenResolver;
  /** The one that pages use here, so that both know what was refused a moment ago. */
  limited: LimitedExchange;
  /** The servers this user reaches, from the deployment's and the user's own settings. */
  resolveServers: (userId: string, user: IUser) => Promise<Record<string, ParsedServerConfig>>;
  isTrusted: OboTrustChecker;
  env: Pick<NodeJS.ProcessEnv, 'GRAPH_API_SCOPES'>;
}

/**
 * The tokens of the sign-in that a run carries, or `null` where this process has none for it. The
 * token of an API caller is the one the run sends back, if it is the one its ticket was made for.
 */
export async function issueRunTokens(
  deps: Pick<RunSignInDependencies, 'readPerson' | 'issue' | 'tickets'>,
  { signIn }: RunTicket,
  user: IUser,
  { issued, renew, caller }: { issued?: string; renew?: boolean; caller?: BackgroundSignInTokens },
): Promise<BackgroundSignInTokens | null> {
  if (!signIn) return null;
  if (signIn.kind === 'caller') {
    return caller && digestToken(caller.access_token) === signIn.digest ? caller : null;
  }
  const options = { issued, renew: renew && (await deps.tickets.claimRenewal(user.id)) };
  return signIn.kind === 'person'
    ? deps.readPerson(signIn.person, user, options)
    : deps.issue(signIn, user, options);
}

/**
 * The web side. Whose token it is, which sign-in it comes from and what it may be exchanged for
 * are read from the ticket and from this process's own settings, never from the question.
 */
export function addRunSignInCalls(
  router: Router,
  answer: RunAnswers,
  deps: RunSignInDependencies,
): void {
  /** Whether a model endpoint or a server of this user is configured to be sent the ID token. */
  async function usesIdToken(user: IUser): Promise<boolean> {
    const { endpoints } = await deps.getConfig(user);
    if (endpoints && forwardsIdToken(endpoints)) return true;
    const servers = await deps.resolveServers(user.id, user);
    return Object.values(servers).some((server) => getOpenIDCredential(server) === 'id_token');
  }

  /** The tokens for the run itself, without the ID token unless something is sent it. */
  async function give(
    { run, user }: Admitted,
    { issued, renew }: z.infer<typeof tokenRequest>,
  ): Promise<BackgroundSignInTokens | null> {
    const tokens = await issueRunTokens(deps, run, user, { issued, renew });
    if (!tokens?.id_token || (await usesIdToken(user))) return tokens;
    const { id_token: _unused, ...rest } = tokens;
    return rest;
  }

  async function targetOf(user: IUser, name?: string): Promise<ExchangeTarget | undefined> {
    if (!name) return deps.env.GRAPH_API_SCOPES?.trim() || DEFAULT_GRAPH_SCOPES;
    const { [name]: server } = await deps.resolveServers(user.id, user);
    if (!server?.obo) return;
    const { source, author, dbId } = server;
    return (await deps.isTrusted({ source, author, dbId }))
      ? getExchangeTarget(server.obo)
      : undefined;
  }

  /** How long a refusal counts is this deployment's setting for the user, as for their pages. */
  async function limitedFor(user: IUser): Promise<OboTokenResolver> {
    const { exhibits } = await deps.getConfig(user);
    const { mcp } = exhibitsConfigSchema.shape.live.parse(exhibits?.live);
    return deps.limited(mcp.exchangeRetrySeconds);
  }

  async function exchange(
    { run, user }: Admitted,
    { server, fresh, limited, assertion }: z.infer<typeof exchangeRequest>,
  ): Promise<object> {
    const { runId, userId, tenantId } = run;
    const caller = assertion ? { access_token: assertion } : undefined;
    const [resolve, target, tokens] = await Promise.all([
      limited ? limitedFor(user) : deps.exchange,
      targetOf(user, server),
      issueRunTokens(deps, run, user, { issued: assertion, caller }),
    ]);
    if (!target) throw new RunRefusal('exchange_not_configured', runId);
    if (!tokens) throw new RunRefusal('no_sign_in', runId);
    logger.info("[agent host] A run exchanges its user's token", { runId, userId, server });
    const context = createAuthIdentityContext({ user, requestUser: user, tenantId });
    return resolve(user, tokens.access_token, target, !fresh, context, server);
  }

  router.post('/token', answer(tokenRequest, give));
  router.post('/exchange', answer(exchangeRequest, exchange));
}

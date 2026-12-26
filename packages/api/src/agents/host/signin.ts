import { z } from 'zod';
import { exhibitsConfigSchema } from 'librechat-data-provider';
import { logger, tenantStorage } from '@librechat/data-schemas';
import type {
  AllMethods,
  AppConfig,
  IUser,
  ResponseStorage,
  StoredResponseStatus,
} from '@librechat/data-schemas';
import type { Response, Router } from 'express';
import type { BackgroundSignInRequiredReason } from '~/auth/background/errors';
import type { GenerationJobManager } from '~/stream/GenerationJobManager';
import type { OboTokenResolver, OboTrustChecker } from '~/mcp/oauth/obo';
import type { BackgroundSignInTokens } from '~/auth/background/service';
import type { RemoteTokenSource } from '~/auth/background/http';
import type { TicketLedger, TurnGeneration } from './ledger';
import type { LimitedExchange } from '~/mcp/oauth/exchange';
import type { ParsedServerConfig } from '~/mcp/types';
import type { RunSignIn, RunTicket } from './ticket';
import type { createPersonTokens } from './person';
import type { RunHostSettings } from './settings';
import {
  BACKGROUND_SIGN_IN_REQUIRED_CODE,
  BackgroundSignInRequiredError,
} from '~/auth/background/errors';
import { getOboFailureReason, isRetryableOboExchangeError } from '~/mcp/oauth/obo';
import { createAuthIdentityContext } from '~/utils/identity';
import { digestToken, readRunTicket } from './ticket';
import { forwardsIdToken } from '~/middleware/openid';
import { getSafeErrorMetadata } from '~/utils/errors';
import { getRunTicket, getRunTurn } from './context';
import { DEFAULT_GRAPH_SCOPES } from '~/utils/oidc';
import { withSourceIdentity } from '~/app/service';
import { getOpenIDCredential } from '~/mcp/utils';
import { turnSchema } from './ledger';

/** Where the web process answers a run that needs a token of its user. */
export const RUN_SIGN_IN_PATHS = {
  token: '/api/agents/host/token',
  exchange: '/api/agents/host/exchange',
} as const;

const reasons = [
  'missing',
  'expired',
  'idle',
  'refused',
  'unreadable',
  'identity_mismatch',
  'permission_lost',
  'not_eligible',
] as const satisfies readonly BackgroundSignInRequiredReason[];

const runQuestion = z.object({
  ticket: z.string(),
  /** The generation of a chat turn, for when the answer that named it was lost. */
  turn: turnSchema.optional(),
});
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
const refusalSchema = z.object({
  error: z.object({
    code: z.string(),
    reason: z.enum(reasons).optional(),
    retryable: z.boolean().optional(),
  }),
});

/** The web process did not give a token. Carries its code only, never what a provider wrote. */
export class RunSignInError extends Error {
  /** Where the exchange's own callers read a code they tell apart. */
  readonly oboFailureReason: string;

  constructor(
    readonly code: string,
    readonly retryable: boolean,
  ) {
    super(`The web process gave no token (${code})`);
    this.name = 'RunSignInError';
    this.oboFailureReason = code;
  }
}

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

/** The run process's side. Each question is asked once; whoever needs the token may ask again. */
export function createRunSignInClient({
  web,
  tokenTimeoutMs,
}: Pick<RunHostSettings, 'web' | 'tokenTimeoutMs'>): RunSignInClient {
  async function ask(path: string, question: object, signal?: AbortSignal): Promise<unknown> {
    const ticket = getRunTicket();
    if (!ticket) throw new RunSignInError('missing_run_ticket', false);
    const timeout = AbortSignal.timeout(tokenTimeoutMs);
    let response: globalThis.Response;
    let answer: unknown;
    try {
      response = await fetch(new URL(path, web.url), {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${web.token}` },
        body: JSON.stringify({ ...question, ticket, turn: getRunTurn() }),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      answer = await response.json();
    } catch {
      signal?.throwIfAborted();
      throw new RunSignInError('unavailable', true);
    }
    if (response.ok) return answer;
    const refusal = refusalSchema.safeParse(answer);
    if (!refusal.success) throw new RunSignInError('unavailable', response.status >= 500);
    const { code, reason, retryable = response.status >= 500 } = refusal.data.error;
    if (code === BACKGROUND_SIGN_IN_REQUIRED_CODE && reason) {
      throw new BackgroundSignInRequiredError(reason);
    }
    throw new RunSignInError(code, retryable);
  }

  const token: RunSignInClient['token'] = async ({ signal, ...question }) =>
    tokensSchema.nullable().parse(await ask(RUN_SIGN_IN_PATHS.token, question, signal));

  return {
    token,
    source: () => {
      let issued: string | undefined;
      return async ({ forceRefresh, signal } = {}) => {
        const tokens = await token({ issued, renew: forceRefresh, signal });
        issued = tokens?.access_token ?? issued;
        return tokens;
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
      (user, assertion, scopes, fromCache = true, identityContext, server) =>
        remote
          ? remote.exchange({ assertion, server, fresh: !fromCache })
          : local(user, assertion, scopes, fromCache, identityContext, server),
    limitedVia: (local) => (retrySeconds) => {
      const exchange = local(retrySeconds);
      return (user, assertion, scopes, fromCache = true, identityContext, server) =>
        remote
          ? remote.exchange({ assertion, server, fresh: !fromCache, limited: true })
          : exchange(user, assertion, scopes, fromCache, identityContext, server);
    },
  };
}

export interface RunSignInDependencies {
  signingSecret: () => string;
  tickets: Pick<TicketLedger, 'read' | 'end' | 'follow' | 'claimRenewal'>;
  /** Says how far the generation of a chat turn is. */
  jobs: Pick<typeof GenerationJobManager, 'getGenerationSettlementState'>;
  db: Pick<AllMethods, 'findUser' | 'isAgentTriggerPrincipalActive'>;
  responses: Pick<ResponseStorage, 'readState'>;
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

/** The ticket or this deployment does not allow what a run asked for. Asking again changes nothing. */
class RunSignInRefusal extends Error {
  constructor(
    readonly code: string,
    readonly runId?: string,
  ) {
    super(`A run was refused a token (${code})`);
    this.name = 'RunSignInRefusal';
  }
}

const ENDED: ReadonlySet<StoredResponseStatus> = new Set<StoredResponseStatus>([
  'completed',
  'failed',
  'incomplete',
  'cancelled',
]);

/** A chat turn names its generation long before this, or it began none. */
const TURN_START_MS = 10 * 60 * 1000;

interface Admitted {
  run: RunTicket;
  user: IUser;
}

/**
 * The web side. Whose token it is, which sign-in it comes from and what it may be exchanged for
 * are read from the ticket and from this process's own settings, never from the question.
 */
export function addRunSignInCalls(
  router: Router,
  graceMs: () => number,
  deps: RunSignInDependencies,
): void {
  /** When the run ended, or nothing while it goes on. A response that is gone ended long ago. */
  async function endOf(run: RunTicket, named?: TurnGeneration): Promise<number | undefined> {
    const { ticketId } = run;
    if (run.queued) {
      const response = await deps.responses.readState(run, run.runId);
      if (!response) return 0;
      return ENDED.has(response.status) ? response.updatedAt.getTime() : undefined;
    }
    const noted = await deps.tickets.read(ticketId);
    if (typeof noted === 'number') return noted;
    if (!run.turn) return undefined;
    const entry = noted ?? named;
    if (!entry) return run.issuedAt + TURN_START_MS;
    if (!noted) await deps.tickets.follow(ticketId, entry);
    /** Its chat may be at a later turn by now, whose job is not this run's. */
    const job = await deps.jobs.getGenerationSettlementState(entry.streamId);
    if (job && job.createdAt !== entry.createdAt) return job.createdAt;
    if (job?.status === 'running' || job?.status === 'requires_action') return undefined;
    if (job?.completedAt != null) return job.completedAt;
    await deps.tickets.end(ticketId);
    return Date.now();
  }

  /** The run and its user, while the run may still ask. */
  async function admit({ ticket, turn }: z.infer<typeof runQuestion>): Promise<Admitted> {
    const run = readRunTicket(ticket, deps.signingSecret());
    if (!run) throw new RunSignInRefusal('invalid_run_ticket');
    const { userId, tenantId } = run;
    const [endedAt, found, isActive] = await tenantStorage.run({ tenantId, userId }, async () =>
      Promise.all([
        endOf(run, turn),
        deps.db.findUser({ _id: userId }),
        deps.db.isAgentTriggerPrincipalActive(userId),
      ]),
    );
    if (endedAt != null && endedAt + graceMs() <= Date.now()) {
      throw new RunSignInRefusal('run_ended', run.runId);
    }
    if (!found || !isActive || (found.tenantId ?? tenantId) !== tenantId) {
      throw new RunSignInRefusal('run_user_unavailable', run.runId);
    }
    /** The stored account is a plain record, which has no `id` of its own. */
    return { run, user: Object.assign({}, withSourceIdentity(found), { id: userId }) };
  }

  async function issue(
    { signIn }: RunTicket,
    user: IUser,
    { issued, renew }: { issued?: string; renew?: boolean },
  ): Promise<BackgroundSignInTokens | null> {
    if (!signIn || signIn.kind === 'caller') return null;
    const options = { issued, renew: renew && (await deps.tickets.claimRenewal(user.id)) };
    return signIn.kind === 'person'
      ? deps.readPerson(signIn.person, user, options)
      : deps.issue(signIn, user, options);
  }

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
    const tokens = await issue(run, user, { issued, renew });
    if (!tokens?.id_token || (await usesIdToken(user))) return tokens;
    const { id_token: _unused, ...rest } = tokens;
    return rest;
  }

  async function scopesOf(user: IUser, name?: string): Promise<string | undefined> {
    if (!name) return deps.env.GRAPH_API_SCOPES?.trim() || DEFAULT_GRAPH_SCOPES;
    const { [name]: server } = await deps.resolveServers(user.id, user);
    if (!server?.obo) return;
    const { source, author, dbId } = server;
    return (await deps.isTrusted({ source, author, dbId })) ? server.obo.scopes : undefined;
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
    const { signIn, runId, userId, tenantId } = run;
    const isCallers =
      signIn?.kind === 'caller' && assertion != null && digestToken(assertion) === signIn.digest;
    const [resolve, scopes, tokens] = await Promise.all([
      limited ? limitedFor(user) : deps.exchange,
      scopesOf(user, server),
      isCallers ? { access_token: assertion } : issue(run, user, { issued: assertion }),
    ]);
    if (!scopes) throw new RunSignInRefusal('exchange_not_configured', runId);
    if (!tokens) throw new RunSignInRefusal('no_sign_in', runId);
    logger.info("[agent host] A run exchanges its user's token", { runId, userId, server });
    const context = createAuthIdentityContext({ user, requestUser: user, tenantId });
    return resolve(user, tokens.access_token, scopes, !fresh, context, server);
  }

  const refuse = (
    res: Response,
    status: number,
    error: { code: string; reason?: BackgroundSignInRequiredReason; retryable?: boolean },
  ): void => void res.status(status).json({ error });

  /** What a provider or the store wrote can quote a credential, so only a code is passed on. */
  function fail(res: Response, error: unknown): void {
    if (error instanceof BackgroundSignInRequiredError) {
      return refuse(res, 403, { code: error.code, reason: error.reason });
    }
    if (error instanceof RunSignInRefusal) {
      const { code, runId } = error;
      logger.warn('[agent host] A run was refused a token', { code, runId });
      return refuse(res, 403, { code: error.code });
    }
    logger.error('[agent host] A run got no token', getSafeErrorMetadata(error));
    const retryable = isRetryableOboExchangeError(error);
    const code = getOboFailureReason(error) ?? 'token_unavailable';
    refuse(res, retryable ? 503 : 502, { code, retryable });
  }

  const answer =
    <T extends z.infer<typeof runQuestion>>(
      schema: z.ZodType<T>,
      work: (admitted: Admitted, question: T) => Promise<object | null>,
    ) =>
    async (req: { body?: unknown }, res: Response): Promise<void> => {
      res.set('Cache-Control', 'no-store');
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) return refuse(res, 400, { code: 'invalid_token_request' });
      try {
        const admitted = await admit(parsed.data);
        const { userId, tenantId } = admitted.run;
        res.json(
          await tenantStorage.run({ tenantId, userId }, async () => work(admitted, parsed.data)),
        );
      } catch (error) {
        fail(res, error);
      }
    };

  router.post('/token', answer(tokenRequest, give));
  router.post('/exchange', answer(exchangeRequest, exchange));
}

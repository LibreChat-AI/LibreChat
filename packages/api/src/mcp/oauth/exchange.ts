import { createHash } from 'node:crypto';
import type { IUser } from '@librechat/data-schemas';
import type { OboTokenResolver, OboTrustChecker, UpstreamTokenProvider } from './obo';
import type { AuthIdentityContext } from '~/utils/identity';
import type { GraphTokenResolver } from '~/utils/graph';
import type { ParsedServerConfig } from '../types';
import type { ExchangeTarget } from './request';
import type { MCPOAuthTokens } from './types';
import {
  fillGraphToken,
  getGraphScopes,
  mcpOptionsContainGraphTokenPlaceholder,
} from '~/utils/graph';
import { createOpenIDOboIdentityTuple, serializeAuthIdentityTuple } from '~/utils/identity';
import { awaitOboOperation, getOboFailureReason, isRetryableOboExchangeError } from './obo';
import { OboTokenResolutionError, resolveOboToken } from '~/mcp/oauth';
import { getSafeErrorMetadata, isAbortError } from '~/utils/errors';
import { applyRequestHeaders, isUserSourced } from '../utils';
import { isPluginSourced } from '~/utils/env';
import { getExchangeTarget } from './request';

/** Whoever configured the exchange may no longer do that. */
export class OboNotTrustedError extends Error {
  constructor() {
    super('OBO is not permitted for this MCP server.');
    this.name = 'OboNotTrustedError';
  }
}

export interface ServerTokenRequest {
  user: IUser;
  /** The server the token is for. Undefined for Microsoft Graph. */
  serverName?: string;
  server: { source?: string; author?: string; dbId?: string };
  /** What the token is made for. */
  target: ExchangeTarget;
  resolver: OboTokenResolver;
  trustChecker?: OboTrustChecker;
  upstreamTokenProvider?: UpstreamTokenProvider;
  identityContext?: AuthIdentityContext;
  /** Past the cache, after the server has rejected the last one. */
  forceRefresh?: boolean;
  signal?: AbortSignal;
}

/**
 * The token of this person for one server, made from their sign-in as it is now. Every request to
 * such a server gets its token here. Rejects with {@link OboNotTrustedError} or
 * {@link OboTokenResolutionError}.
 */
export async function getServerToken({
  user,
  server,
  target,
  signal,
  resolver,
  serverName,
  trustChecker,
  forceRefresh,
  identityContext,
  upstreamTokenProvider,
}: ServerTokenRequest): Promise<MCPOAuthTokens> {
  if (!upstreamTokenProvider) {
    throw new OboTokenResolutionError(
      'missing_upstream_provider',
      'No upstream credential provider is configured for this OBO MCP tool.',
    );
  }
  const { source, author, dbId } = server;
  if (trustChecker && !(await trustChecker({ source, author, dbId }))) {
    throw new OboNotTrustedError();
  }
  return awaitOboOperation(
    resolveOboToken(
      user,
      { target, mcpServer: serverName },
      resolver,
      upstreamTokenProvider,
      identityContext,
      forceRefresh,
    ),
    signal,
  );
}

/** What a server is given in place of the sign-in itself, by what it is made for. */
export interface ExchangedScopes {
  /** For the `Authorization` header. */
  obo?: ExchangeTarget;
  /** For the headers that ask for a token of Microsoft Graph. */
  graph?: string;
}

/**
 * Undefined for a server that gets no exchanged token. `refused`: one that a page may not use. Only
 * the deployment decides where its servers point, and in an address, a process or a sign-in the
 * token would become a part of what the server is known by.
 */
export function getExchangedScopes(
  config: ParsedServerConfig,
): ExchangedScopes | 'refused' | undefined {
  const isOfUser = isUserSourced(config);
  const { headers, ...rest } = { headers: undefined, ...applyRequestHeaders(config) };
  const isOutside = !isOfUser && mcpOptionsContainGraphTokenPlaceholder(rest);
  const hasGraph = !isOfUser && mcpOptionsContainGraphTokenPlaceholder({ headers });
  if (!config.obo && !hasGraph && !isOutside) {
    return undefined;
  }
  if (isOfUser || isOutside || isPluginSourced(config)) {
    return 'refused';
  }
  return {
    ...(config.obo && { obo: getExchangeTarget(config.obo) }),
    ...(hasGraph && { graph: getGraphScopes() }),
  };
}

/** The tokens of one person for one server, for the request that is made next. */
export interface ExchangedTokens {
  obo?: MCPOAuthTokens;
  graph?: GraphTokenResolver & { held: string };
}

export async function exchangeAll(
  { obo, graph }: ExchangedScopes,
  request: Omit<ServerTokenRequest, 'target'>,
): Promise<ExchangedTokens> {
  const [forServer, forGraph] = await Promise.all([
    obo ? getServerToken({ ...request, target: obo }) : undefined,
    graph ? getServerToken({ ...request, serverName: undefined, target: graph }) : undefined,
  ]);
  const held = forGraph?.access_token;
  return {
    ...(forServer && { obo: forServer }),
    ...(held && {
      graph: Object.assign(
        async () => ({ access_token: held, token_type: 'Bearer', expires_in: 0, scope: '' }),
        { held },
      ),
    }),
  };
}

/** Whether these are other tokens, so that trying again with them can help. */
export const isReplaced = (before: ExchangedTokens, after: ExchangedTokens): boolean =>
  before.obo?.access_token !== after.obo?.access_token || before.graph?.held !== after.graph?.held;

/** The headers of one request, complete. */
export function authorizeHeaders(
  headers: Record<string, string>,
  { obo, graph }: ExchangedTokens,
): Record<string, string> {
  const filled = graph ? fillGraphToken(headers, graph.held) : headers;
  if (!obo) {
    return filled;
  }
  const others = Object.entries(filled).filter(([key]) => key.toLowerCase() !== 'authorization');
  return { ...Object.fromEntries(others), Authorization: `Bearer ${obo.access_token}` };
}

const MAX_REMEMBERED = 10_000;

interface Exchange {
  until: number;
  /** The identity provider has refused it. */
  isRefused?: true;
  /** The new token, while it is on its way. */
  work?: ReturnType<OboTokenResolver>;
}

/** An answer of the protocol that says "not now". */
const isBusy = (error: unknown): boolean =>
  error instanceof Error &&
  'error' in error &&
  (error.error === 'temporarily_unavailable' || error.error === 'server_error');

/**
 * Whether the identity provider has said no. An outage can look like anything: a client without a
 * connection or with an answer that it cannot read gives no status. Every other failure can end by
 * itself, whatever it is tagged with.
 */
function isRefusal(error: unknown): boolean {
  if (isRetryableOboExchangeError(error) || isBusy(error)) {
    return false;
  }
  if (getOboFailureReason(error) !== undefined) {
    return true;
  }
  const { status } = getSafeErrorMetadata(error);
  return status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429;
}

const failed = (message: string, retryable: boolean): Error =>
  Object.assign(new Error(message), { retryable });

/** Exchanges for callers that ask again by themselves, which leave a refusal alone for a time. */
export type LimitedExchange = (retrySeconds: number) => OboTokenResolver;

/**
 * For callers that ask again by themselves. For some time after the identity provider has refused
 * an exchange it is not asked for the same one, and a token that a server does not accept is
 * replaced once. A new sign-in is another exchange, and a provider that could not be reached has
 * not refused. The time is a setting, which can be another one for each caller.
 */
export function limitExchanges(resolve: OboTokenResolver): LimitedExchange {
  const recent = new Map<string, Exchange>();
  const remember = (key: string, until: number, exchange: Omit<Exchange, 'until'>): Exchange => {
    recent.delete(key);
    /** Oldest first, so what has ended is at the front. */
    for (const [old, other] of recent) {
      if (other.until > Date.now() && recent.size < MAX_REMEMBERED) {
        break;
      }
      recent.delete(old);
    }
    const entry = { ...exchange, until };
    recent.set(key, entry);
    return entry;
  };

  return (retrySeconds) =>
    async (user, accessToken, scopes, fromCache = true, identityContext, mcpServer) => {
      const pause = () => Date.now() + retrySeconds * 1_000;
      const identity = createOpenIDOboIdentityTuple({ user, identityContext });
      if (!identity) {
        return resolve(user, accessToken, scopes, fromCache, identityContext, mcpServer);
      }
      const signIn = createHash('sha256').update(accessToken).digest('hex');
      const key = JSON.stringify([serializeAuthIdentityTuple(identity), scopes, signIn]);
      const last = recent.get(key);
      const known = last && last.until > Date.now() ? last : undefined;
      if (known?.isRefused) {
        throw failed('The identity provider has refused this a moment ago.', false);
      }
      if (known?.work) {
        return known.work;
      }
      const isNew = !fromCache && !known;
      const work = resolve(user, accessToken, scopes, !isNew, identityContext, mcpServer).catch(
        (error) => {
          throw isAbortError(error) || isRefusal(error)
            ? error
            : failed('The identity provider could not be asked.', true);
        },
      );
      const entry = isNew ? remember(key, pause(), { work }) : last;
      /** What another call has found out meanwhile is newer. */
      const isLatest = () => recent.get(key) === entry;
      try {
        const token = await work;
        if (isNew && isLatest()) {
          remember(key, pause(), {});
        }
        return token;
      } catch (error) {
        if (isLatest() && isRefusal(error)) {
          remember(key, pause(), { isRefused: true });
        } else if (isNew && isLatest()) {
          recent.delete(key);
        }
        throw error;
      }
    };
}

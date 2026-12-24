import type { IUser } from '@librechat/data-schemas';
import type { OboTokenResolver, OboTrustChecker, UpstreamTokenProvider } from './obo';
import type { AuthIdentityContext } from '~/utils/identity';
import type { MCPOAuthTokens } from './types';
import { OboTokenResolutionError, resolveOboToken } from '~/mcp/oauth';
import { awaitOboOperation } from './obo';

/** Whoever configured the exchange may no longer do that. */
export class OboNotTrustedError extends Error {
  constructor() {
    super('OBO is not permitted for this MCP server.');
    this.name = 'OboNotTrustedError';
  }
}

export interface ServerTokenRequest {
  user: IUser;
  server: { source?: string; author?: string; dbId?: string };
  scopes: string;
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
  scopes,
  signal,
  resolver,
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
      { scopes },
      resolver,
      upstreamTokenProvider,
      identityContext,
      forceRefresh,
    ),
    signal,
  );
}

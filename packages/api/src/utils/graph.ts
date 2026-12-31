import type { IUser } from '@librechat/data-schemas';
import type { UpstreamTokenProvider, UpstreamTokenProviderResolver } from '~/mcp/oauth/obo';
import type { ExchangeTarget } from '~/mcp/oauth/request';
import type { AuthIdentityContext } from './identity';
import {
  resolveOboToken,
  awaitOboOperation,
  OBO_SETUP_HINT,
  OboTokenResolutionError,
  createLazyOboUpstreamTokenProvider,
} from '~/mcp/oauth/obo';
import { GRAPH_TOKEN_PLACEHOLDER, DEFAULT_GRAPH_SCOPES } from './oidc';
import { isPluginSourced } from './source';

/**
 * Pre-computed regex for matching the Graph token placeholder.
 * Escapes curly braces in the placeholder string for safe regex use.
 */
const GRAPH_TOKEN_REGEX = new RegExp(GRAPH_TOKEN_PLACEHOLDER.replace(/[{}]/g, '\\$&'), 'g');

type GraphTokenResolvable =
  | string
  | string[]
  | boolean
  | number
  | null
  | undefined
  | Record<string, string | string[] | boolean | number | null | undefined>;

/**
 * Response from a Graph API token exchange.
 */
export interface GraphTokenResponse {
  access_token: string;
  token_type: string;
  expires_in: number;
  scope: string;
}

/**
 * Function type for resolving Graph API tokens via OBO flow.
 * This function is injected from the main API layer since it requires
 * access to OpenID configuration and caching services.
 */
export interface GraphTokenResolver {
  (
    user: IUser,
    accessToken: string,
    scopes: ExchangeTarget,
    fromCache?: boolean,
  ): Promise<GraphTokenResponse>;
  /** The token, for a caller that has it already. Then nothing is read from the person. */
  held?: string;
}

/** The scopes that a token for Microsoft Graph is asked with. */
export const getGraphScopes = (): string => process.env.GRAPH_API_SCOPES || DEFAULT_GRAPH_SCOPES;

/** For whom a token for Microsoft Graph is made, and from which sign-in. */
export interface GraphTokenOptions {
  user?: IUser;
  graphTokenResolver?: GraphTokenResolver;
  scopes?: string;
  serverName?: string;
  /** The sign-in of the session, which can be renewed. Without one, the sign-in of the request. */
  upstreamTokenProvider?: UpstreamTokenProvider | null;
  upstreamTokenProviderResolver?: UpstreamTokenProviderResolver | null;
  oboIdentityContext?: AuthIdentityContext;
  signal?: AbortSignal;
}

/**
 * Checks if a string contains the Graph token placeholder.
 * @param value - The string to check
 * @returns True if the placeholder is present
 */
export function containsGraphTokenPlaceholder(value: string): boolean {
  return typeof value === 'string' && value.includes(GRAPH_TOKEN_PLACEHOLDER);
}

/**
 * Checks if any value in a record contains the Graph token placeholder.
 * @param record - The record to check (e.g., headers, env vars)
 * @returns True if any value contains the placeholder
 */
export function recordContainsGraphTokenPlaceholder(
  record: Record<string, string> | undefined,
): boolean {
  if (!record || typeof record !== 'object') {
    return false;
  }
  return Object.values(record).some(containsGraphTokenPlaceholder);
}

const fill = (value: string, token: string): string =>
  containsGraphTokenPlaceholder(value) ? value.replace(GRAPH_TOKEN_REGEX, () => token) : value;

/** The values with this token in each place that asks for one. */
export const fillGraphToken = (
  values: Record<string, string>,
  token: string,
): Record<string, string> =>
  Object.fromEntries(Object.entries(values).map(([key, value]) => [key, fill(value, token)]));

/** Without a token, a header that asks for one is left out. */
function fillHeaders(
  headers: Record<string, string> | undefined,
  token: string | undefined,
): Record<string, string> | undefined {
  if (!headers || !recordContainsGraphTokenPlaceholder(headers)) {
    return headers;
  }
  if (token != null) {
    return fillGraphToken(headers, token);
  }
  return Object.fromEntries(
    Object.entries(headers).filter(([, value]) => !containsGraphTokenPlaceholder(value)),
  );
}

function valueContainsGraphTokenPlaceholder(value: GraphTokenResolvable): boolean {
  if (typeof value === 'string') {
    return containsGraphTokenPlaceholder(value);
  }
  if (Array.isArray(value)) {
    return value.some(containsGraphTokenPlaceholder);
  }
  if (value == null || typeof value !== 'object') {
    return false;
  }
  return Object.values(value).some(valueContainsGraphTokenPlaceholder);
}

/**
 * Checks if MCP options contain the Graph token placeholder in connection fields.
 * @param options - The MCP options object
 * @returns True if any field contains the placeholder
 */
export function mcpOptionsContainGraphTokenPlaceholder(options: {
  args?: string[];
  headers?: Record<string, string>;
  env?: Record<string, string>;
  oauth?: OAuthFields;
  oauth_headers?: Record<string, string>;
  url?: string;
}): boolean {
  if (options.url && containsGraphTokenPlaceholder(options.url)) {
    return true;
  }
  if (options.args?.some(containsGraphTokenPlaceholder)) {
    return true;
  }
  if (recordContainsGraphTokenPlaceholder(options.headers)) {
    return true;
  }
  if (recordContainsGraphTokenPlaceholder(options.env)) {
    return true;
  }
  if (recordContainsGraphTokenPlaceholder(options.oauth_headers)) {
    return true;
  }
  return valueContainsGraphTokenPlaceholder(options.oauth);
}

type OAuthFields = Record<string, string | string[] | boolean | number | null | undefined>;

const fillOAuth = (oauth: OAuthFields, token: string): OAuthFields =>
  Object.fromEntries(
    Object.entries(oauth).map(([key, value]) => {
      if (typeof value === 'string') {
        return [key, fill(value, token)];
      }
      return [key, Array.isArray(value) ? value.map((entry) => fill(entry, token)) : value];
    }),
  );

/** What the person has to do, for an error that ends up in a chat. */
function explain(error: OboTokenResolutionError): OboTokenResolutionError {
  let advice = 'Please sign in again with your company account.';
  if (error.retryable) {
    advice = 'Please retry.';
  } else if (error.reason === 'exchange_failed') {
    advice = 'Please sign in again, or check the scopes for Microsoft Graph.';
  } else if (error.reason === 'setup_required') {
    advice = OBO_SETUP_HINT;
  }
  return new OboTokenResolutionError(
    error.reason,
    `No token for Microsoft Graph. ${advice}`,
    error.retryable,
    error,
  );
}

/** Gives nothing where there is nothing to renew. Then the sign-in of the request is used. */
function getProvider(options: GraphTokenOptions, scopes: string): UpstreamTokenProvider {
  const { upstreamTokenProvider, upstreamTokenProviderResolver, serverName = '', signal } = options;
  if (upstreamTokenProvider) {
    return upstreamTokenProvider;
  }
  if (!upstreamTokenProviderResolver) {
    return async () => null;
  }
  const provider = createLazyOboUpstreamTokenProvider(upstreamTokenProviderResolver, signal, {
    mcpServer: serverName,
    scopes,
  });
  return async (request) => {
    try {
      return await provider(request);
    } catch (error) {
      if (
        error instanceof OboTokenResolutionError &&
        error.reason === 'missing_upstream_provider'
      ) {
        return null;
      }
      throw error;
    }
  };
}

/** Undefined for somebody without a company account. Rejects if there is one and no token. */
async function getGraphToken(options: GraphTokenOptions): Promise<string | undefined> {
  const { user, graphTokenResolver, oboIdentityContext, signal } = options;
  if (graphTokenResolver?.held) {
    return graphTokenResolver.held;
  }
  if (!user || (user.provider !== 'openid' && !user.openidId)) {
    return undefined;
  }
  try {
    if (!graphTokenResolver) {
      throw new OboTokenResolutionError(
        'missing_upstream_token',
        'Nothing here can make a token for Microsoft Graph.',
      );
    }
    const scopes = options.scopes || getGraphScopes();
    const { access_token } = await awaitOboOperation(
      resolveOboToken(
        user,
        { target: scopes },
        graphTokenResolver,
        getProvider(options, scopes),
        oboIdentityContext,
      ),
      signal,
    );
    return access_token;
  } catch (error) {
    throw error instanceof OboTokenResolutionError ? explain(error) : error;
  }
}

/**
 * Puts a token for Microsoft Graph in each place that asks for one. This must be called before
 * processMCPEnv, which cannot wait for it.
 *
 * What comes back never has the placeholder in it:
 * - Somebody without a company account gets no such header, and the request goes on without it.
 * - Anything else without a token rejects with {@link OboTokenResolutionError}, so nothing is sent.
 *
 * The configuration of a plugin comes back as it is, since it may not ask for this. A caller must
 * leave out the one of a user.
 */
export async function preProcessGraphTokens<
  T extends {
    args?: string[];
    headers?: Record<string, string>;
    env?: Record<string, string>;
    oauth?: OAuthFields;
    oauth_headers?: Record<string, string>;
    url?: string;
    source?: string;
  },
>(options: T, graphOptions: GraphTokenOptions): Promise<T> {
  if (isPluginSourced(options) || !mcpOptionsContainGraphTokenPlaceholder(options)) {
    return options;
  }

  const token = await getGraphToken(graphOptions);
  const headers = fillHeaders(options.headers, token);
  const oauth_headers = fillHeaders(options.oauth_headers, token);
  const result = {
    ...options,
    ...(headers && { headers }),
    ...(oauth_headers && { oauth_headers }),
  };
  if (!mcpOptionsContainGraphTokenPlaceholder(result)) {
    return result;
  }
  if (token == null) {
    throw explain(
      new OboTokenResolutionError('missing_upstream_token', 'This person has no company account.'),
    );
  }

  const { url, args, env, oauth } = options;
  return {
    ...result,
    ...(url && { url: fill(url, token) }),
    ...(args && { args: args.map((arg) => fill(arg, token)) }),
    ...(env && { env: fillGraphToken(env, token) }),
    ...(oauth && { oauth: fillOAuth(oauth, token) }),
  };
}

/** For a status, which is no reason to stop: undefined as long as there is no token. */
export async function findGraphTokens<T extends Parameters<typeof preProcessGraphTokens>[0]>(
  options: T,
  graphOptions: GraphTokenOptions,
): Promise<T | undefined> {
  try {
    return await preProcessGraphTokens(options, graphOptions);
  } catch (error) {
    if (error instanceof OboTokenResolutionError) {
      return undefined;
    }
    throw error;
  }
}

import jwt from 'jsonwebtoken';
import { createHash } from 'node:crypto';
import { logger } from '@librechat/data-schemas';
import { Permissions, PermissionTypes } from 'librechat-data-provider';
import type { IUser, OIDCTokens } from '@librechat/data-schemas';
import type { TRole } from 'librechat-data-provider';
import type { AuthIdentityContext } from '~/utils/identity';
import type { OpenIDTokenInfo } from '~/utils/oidc';
import type { ExchangeTarget } from './request';
import type { MCPOAuthTokens } from './types';
import { getSkewedTokenExpiresAtMs, getTokenExpiresAtMs } from '~/oauth/expiry';
import { extractOpenIDTokenInfo, isOpenIDTokenValid } from '~/utils/oidc';
import { BackgroundSignInRequiredError } from '~/auth/background/errors';
import { getSafeErrorMetadata, isAbortError } from '~/utils/errors';
import { detachOnAbort } from '~/utils/promises';

export interface OboConfig {
  target: ExchangeTarget;
  /** The server the token is for. */
  mcpServer?: string;
}

/**
 * Function type for performing OBO token exchange.
 * Injected from the main API layer since it requires OpenID configuration and caching.
 */
export type OboTokenResolver = (
  user: IUser,
  accessToken: string,
  target: ExchangeTarget,
  fromCache?: boolean,
  identityContext?: AuthIdentityContext,
  /** Undefined for Microsoft Graph, whose scopes the deployment sets once. */
  mcpServer?: string,
) => Promise<{ access_token: string; expires_in?: number; expires_at?: number }>;

/**
 * Provides the LIVE upstream OpenID tokens at OBO call time, refreshing the
 * server-side session via the IdP refresh-token grant when the access token
 * has expired. Closes over the active Express request so it can read/write
 * `req.session.openidTokens` in place.
 *
 * Contract:
 *   - non-null result: `access_token` MUST be populated; the closure enforces
 *     this internally so callers do not defend against missing access_token.
 *   - null: not applicable, or a bearer-authenticated remote-agent request whose
 *     current upstream token can be read from `user.federatedTokens`.
 *   - throws: refresh was attempted and the IdP rejected it. Caller wraps as
 *     `session_refresh_failed`.
 */
export type UpstreamTokenProvider = (options?: {
  forceRefresh?: boolean;
  signal?: AbortSignal;
}) => Promise<OIDCTokens | null>;

/** Target resolved from server configuration after the OBO trust check. Scopes are not an audience. */
export interface UpstreamTokenTarget {
  readonly mcpServer: string;
  readonly scopes: ExchangeTarget;
}

/** Lazily supplies a renewable upstream-token provider when an OBO server actually needs one. */
export type UpstreamTokenProviderResolver = (options?: {
  signal?: AbortSignal;
  target?: UpstreamTokenTarget;
}) => UpstreamTokenProvider | undefined | Promise<UpstreamTokenProvider | undefined>;

/** Scheduled OBO credentials must not replace the browser's direct-bearer source. */
export function selectMCPUpstreamTokenProvider({
  upstreamTokenProvider,
  upstreamTokenProviderResolver,
  createSessionProvider,
}: {
  upstreamTokenProvider?: UpstreamTokenProvider | null;
  upstreamTokenProviderResolver?: UpstreamTokenProviderResolver | null;
  createSessionProvider: () => UpstreamTokenProvider;
}): UpstreamTokenProvider | null | undefined {
  return upstreamTokenProviderResolver
    ? upstreamTokenProvider
    : (upstreamTokenProvider ?? createSessionProvider());
}

function normalizeOboCancellation(error: unknown, signal?: AbortSignal): unknown {
  if (signal?.aborted && error === signal.reason && !isAbortError(error)) {
    return Object.assign(new Error('The operation was aborted.', { cause: error }), {
      name: 'AbortError',
    });
  }
  return error;
}

/** Detach cancelled callers and preserve cancellation for arbitrary AbortController reasons. */
export async function awaitOboOperation<T>(
  operation: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  try {
    return await detachOnAbort(operation, signal);
  } catch (error) {
    throw normalizeOboCancellation(error, signal);
  }
}

/** Keep lookup failures inside resolveOboToken's typed failure boundary. */
export function createLazyOboUpstreamTokenProvider(
  resolver: UpstreamTokenProviderResolver,
  signal?: AbortSignal,
  target?: UpstreamTokenTarget,
): UpstreamTokenProvider {
  let pending: Promise<UpstreamTokenProvider | undefined> | undefined;
  return async (options) => {
    const effectiveSignal = options?.signal ?? signal;
    try {
      effectiveSignal?.throwIfAborted();
      pending ??= Promise.resolve()
        .then(() => {
          effectiveSignal?.throwIfAborted();
          return resolver({ signal: effectiveSignal, ...(target ? { target } : {}) });
        })
        .catch((error) => {
          pending = undefined;
          throw error;
        });
      const provider = await detachOnAbort(pending, effectiveSignal);
      effectiveSignal?.throwIfAborted();
      if (!provider) {
        pending = undefined;
        throw new OboTokenResolutionError(
          'missing_upstream_provider',
          'No renewable upstream credential provider is available for this MCP server.',
        );
      }
      return await detachOnAbort(
        provider({ ...options, signal: effectiveSignal }),
        effectiveSignal,
      );
    } catch (error) {
      throw normalizeOboCancellation(error, effectiveSignal);
    }
  };
}

/** What an administrator has to do about `setup_required`. Signing in again does not help. */
export const OBO_SETUP_HINT = 'An administrator has to correct this.';

export type OboTokenResolutionReason =
  | 'missing_upstream_provider'
  | 'missing_upstream_token'
  | 'missing_upstream_access_token'
  | 'empty_exchange_response'
  | 'exchange_failed'
  /** The provider wants the person to do something first, such as confirm with a second factor. */
  | 'interaction_required'
  /** The scope of the server is wrong, or nobody has consented to it. */
  | 'setup_required'
  | 'session_refresh_failed';

const RETRYABLE_OBO_STATUS_CODES = new Set([429, 500, 502, 503, 504]);
const RETRYABLE_OBO_ERROR_CODES = new Set(['ETIMEDOUT', 'ECONNRESET', 'EAI_AGAIN', 'ENOTFOUND']);

function getErrorStatus(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') {
    return undefined;
  }

  const candidate = error as {
    status?: number;
    statusCode?: number;
    response?: { status?: number };
  };

  return candidate.status ?? candidate.statusCode ?? candidate.response?.status;
}

function getErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object' || !('code' in error)) {
    return undefined;
  }

  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code.toUpperCase() : undefined;
}

function getErrorRetryableFlag(error: unknown): boolean | undefined {
  if (!error || typeof error !== 'object' || !('retryable' in error)) {
    return undefined;
  }

  const retryable = (error as { retryable?: unknown }).retryable;
  return typeof retryable === 'boolean' ? retryable : undefined;
}

export function getOboFailureReason(error: unknown): OboTokenResolutionReason | undefined {
  if (!error || typeof error !== 'object' || !('oboFailureReason' in error)) {
    return undefined;
  }

  const reason = (error as { oboFailureReason?: unknown }).oboFailureReason;
  if (reason === 'empty_exchange_response') {
    return reason;
  }

  return undefined;
}

export class OboTokenResolutionError extends Error {
  public readonly reason: OboTokenResolutionReason;
  public readonly retryable: boolean;
  public readonly userMessage: string;
  /** Of an error from elsewhere only its kind: a provider may repeat the request in its text. */
  public override readonly cause?: unknown;

  constructor(
    reason: OboTokenResolutionReason,
    userMessage: string,
    retryable = false,
    cause?: unknown,
  ) {
    super(userMessage);
    this.name = 'OboTokenResolutionError';
    this.reason = reason;
    this.retryable = retryable;
    this.userMessage = userMessage;
    this.cause =
      cause === undefined || cause instanceof OboTokenResolutionError
        ? cause
        : getSafeErrorMetadata(cause);
  }
}

/** The answer of the protocol to a token that the provider no longer takes (RFC 6749, 5.2). */
export const REFUSED_GRANT = 'invalid_grant';

/** What a provider calls a step that only the person can take, in `error` or Entra's `suberror`. */
export const NEEDS_INTERACTION = 'interaction_required';
const INTERACTIONS = new Set([
  NEEDS_INTERACTION,
  'login_required',
  'basic_action',
  'additional_action',
  'message_only',
  'user_password_expired',
]);
const NEEDS_CONSENT = 'consent_required';
/** What is asked for cannot be given, whoever signs in. Entra has its own word for the target. */
const SETUP = new Set([
  NEEDS_CONSENT,
  'invalid_scope',
  'invalid_target',
  'invalid_resource',
  /** Keycloak, when the sign-in token is not meant for LibreChat's own client. */
  'access_denied',
]);
/** The other codes of RFC 6749 for a refused token request. */
const REFUSALS = new Set([
  REFUSED_GRANT,
  'invalid_client',
  'invalid_request',
  'invalid_token',
  'unauthorized_client',
  'unsupported_grant_type',
]);

/** Why the identity provider refused an exchange, in fixed words and numbers only. */
export interface ProviderRefusal {
  error?: string;
  suberror?: string;
  /** Entra's error numbers, without the `AADSTS` before them. */
  codes?: number[];
}

const isKnown = (value: unknown): value is string =>
  typeof value === 'string' && [REFUSALS, INTERACTIONS, SETUP].some((words) => words.has(value));

/**
 * What of a provider's refusal may be logged. Its description may repeat the request, and with it
 * a token, so only codes on a fixed list are kept. In a process that asks the web process there is
 * the one code that it passed on.
 */
export function getProviderRefusal(error: unknown): ProviderRefusal {
  if (!error || typeof error !== 'object') return {};
  const passed = 'oboFailureReason' in error ? error.oboFailureReason : undefined;
  const code = 'error' in error ? error.error : passed;
  const answer = 'cause' in error ? error.cause : undefined;
  const detail = answer && typeof answer === 'object' ? answer : {};
  const suberror = 'suberror' in detail ? detail.suberror : undefined;
  const numbers = 'error_codes' in detail ? detail.error_codes : undefined;
  const codes = Array.isArray(numbers) ? numbers.filter(Number.isInteger).slice(0, 5) : [];
  return {
    ...(isKnown(code) && { error: code }),
    ...(isKnown(suberror) && { suberror }),
    ...(codes.length > 0 && { codes }),
  };
}

/** The provider's codes for the text of a log line, because the console shows nothing else. */
export function nameRefusal(error: unknown): string {
  const codes = Object.values(getProviderRefusal(error)).flat();
  return codes.length > 0 ? `: ${codes.join(', ')}` : '';
}

/**
 * The code of a refusal that signing in again does not end, because the scope of the server is
 * wrong or not consented to. Entra answers both alike.
 */
export function getSetupRefusal(error: unknown): string | undefined {
  const { error: code = '', suberror = '' } = getProviderRefusal(error);
  return [suberror, code].find((word) => SETUP.has(word));
}

/** The code that says to another process why the provider refused, where that can be told. */
export function getRefusalCode(error: unknown): string | undefined {
  if (isRefusedGrant(error)) return REFUSED_GRANT;
  if (isInteractionRequired(error)) return NEEDS_INTERACTION;
  return getSetupRefusal(error);
}

/** How Microsoft Graph is named as the audience of a token, by its id or its address. */
const GRAPH_AUDIENCE =
  /^(?:00000003-0000-0000-c000-000000000000|https:\/\/graph\.microsoft\.com\/?)$/;

/**
 * Entra issues the sign-in token for Microsoft Graph when LibreChat does not ask for a scope of its
 * own API, and exchanges no such token. Only read for the reason that is given, never trusted.
 */
function isGraphToken(token: string): boolean {
  const claims = jwt.decode(token);
  return (
    claims != null &&
    typeof claims === 'object' &&
    [claims.aud].flat().some((audience) => GRAPH_AUDIENCE.test(audience ?? ''))
  );
}

/** Whether only the person can end the refusal, at the provider's own sign-in page. */
export function isInteractionRequired(error: unknown): boolean {
  const { error: code = '', suberror = '' } = getProviderRefusal(error);
  return INTERACTIONS.has(code) || INTERACTIONS.has(suberror);
}

/**
 * Whether the identity provider turned down the sign-in token itself, so that a new one can help.
 * The client keeps the code of the answer in `error` and the whole answer in `cause`. In a process
 * that asks the web process it is what that one passed on.
 */
export function isRefusedGrant(error: unknown): boolean {
  if (error && typeof error === 'object' && 'isSignInRefused' in error) return true;
  const { error: code } = getProviderRefusal(error);
  return code === REFUSED_GRANT && !getSetupRefusal(error) && !isInteractionRequired(error);
}

export function isRetryableOboExchangeError(error: unknown): boolean {
  const taggedRetryable = getErrorRetryableFlag(error);
  if (taggedRetryable != null) {
    return taggedRetryable;
  }

  const status = getErrorStatus(error);
  if (status != null && RETRYABLE_OBO_STATUS_CODES.has(status)) {
    return true;
  }

  const code = getErrorCode(error);
  if (code != null && RETRYABLE_OBO_ERROR_CODES.has(code)) {
    return true;
  }

  if (!error || typeof error !== 'object' || !('message' in error)) {
    return false;
  }

  const message = String((error as { message?: unknown }).message ?? '').toLowerCase();
  return (
    message.includes('timed out') ||
    message.includes('timeout') ||
    message.includes('econnreset') ||
    message.includes('socket hang up') ||
    message.includes('temporarily unavailable') ||
    message.includes('too many requests') ||
    message.includes('service unavailable')
  );
}

/**
 * Resolves the upstream OpenID token info used for the OBO exchange. The live
 * session (via `upstreamTokenProvider`) is the preferred source because it can
 * inline-refresh an expired access token. When no live session exists — the
 * OIDC remote-agent flow verifies a bearer token and attaches it to
 * `user.federatedTokens` without an Express session — fall back to the token
 * snapshot on the user via `extractOpenIDTokenInfo`. Returns null when neither
 * source yields a token; the caller maps that to `missing_upstream_token`.
 */
function buildUpstreamTokenInfo(
  user: IUser,
  liveTokens: OIDCTokens | null,
): OpenIDTokenInfo | null {
  if (liveTokens) {
    return {
      accessToken: liveTokens.access_token,
      idToken: liveTokens.id_token,
      expiresAt: liveTokens.expires_at,
      userId: user.openidId || user.id,
      userEmail: user.email,
      userName: user.name || user.username,
    };
  }
  return extractOpenIDTokenInfo(user);
}

/** The tokens of the sign-in as they are now. Every failure to renew them is typed here. */
async function readUpstreamTokens(
  provide: UpstreamTokenProvider,
  options?: { forceRefresh: true },
): Promise<OIDCTokens | null> {
  try {
    return await provide(options);
  } catch (error) {
    /** The person has left no sign-in for such runs, which has a way out of its own. */
    if (isAbortError(error) || error instanceof BackgroundSignInRequiredError) throw error;
    if (error instanceof OboTokenResolutionError && error.reason === 'missing_upstream_provider') {
      throw error;
    }
    logger.error('[OBO] Upstream session refresh failed:', getSafeErrorMetadata(error));
    const retryable = isRetryableOboExchangeError(error);
    throw new OboTokenResolutionError(
      'session_refresh_failed',
      retryable
        ? 'Temporary sign-in session refresh failure.'
        : 'Your sign-in session expired and could not be refreshed. Please sign in again.',
      retryable,
      error,
    );
  }
}

/** A sign-in token is renewed early at most this often, however many exchanges are refused. */
export const EARLY_RENEWAL_INTERVAL_MS = 60_000;

/** By digest, until when a token that came from an early renewal is not replaced by another one. */
const renewedEarly = new Map<string, number>();

const digestOf = (token: string): string => createHash('sha256').update(token).digest('hex');

function noteEarlyRenewal(token: string): void {
  const now = Date.now();
  for (const [digest, until] of renewedEarly) {
    if (until <= now) renewedEarly.delete(digest);
  }
  renewedEarly.set(digestOf(token), now + EARLY_RENEWAL_INTERVAL_MS);
}

/**
 * What to use instead of a sign-in token that the provider has ended before its time. Another call
 * may have renewed it already, so the source is read before it is told to renew. Undefined when
 * there is no other token, as for an API caller, whose bearer only the caller can replace, and when
 * the refused one was itself renewed a moment ago: the provider then refuses for another reason.
 */
async function replaceUpstreamToken(
  provide: UpstreamTokenProvider,
  refused: string,
): Promise<string | undefined> {
  const held = await readUpstreamTokens(provide);
  if (held?.access_token !== refused) return held?.access_token;
  if ((renewedEarly.get(digestOf(refused)) ?? 0) > Date.now()) return undefined;
  const renewed = (await readUpstreamTokens(provide, { forceRefresh: true }))?.access_token;
  /** A provider may give the same token again. That was a renewal too, and it did not help. */
  noteEarlyRenewal(renewed || refused);
  return renewed && renewed !== refused ? renewed : undefined;
}

/**
 * Performs an OBO token exchange for the given user and MCP server OBO config.
 * Returns MCPOAuthTokens suitable for injection into the MCP connection.
 *
 * The `upstreamTokenProvider` closure is the authoritative source of the user's
 * upstream OpenID access token at call time — it reads from the live session and
 * may inline-refresh via the IdP refresh-token grant when the token has expired.
 * This avoids relying on a stale snapshot frozen onto `user.federatedTokens` at
 * request validation, which is what previously caused the walk-away failure mode
 * ("No valid OpenID access token is available for OBO exchange") on long-running
 * tool calls. Required (not optional) so wiring bugs surface at compile time.
 *
 * When the provider yields no live session (it resolves to null), this falls
 * back to `user.federatedTokens` so the OIDC remote-agent flow — whose request
 * itself carries that verified upstream bearer — still works. Browser requests
 * whose Express session was cleared reject in the provider instead of reaching
 * this fallback with a stale strategy-time snapshot.
 *
 * A provider can end the upstream token before its time. When it refuses the exchange for that
 * reason, the token is renewed and exchanged once more; a second refusal is final, and a token
 * that was just renewed for this is not renewed again for a minute.
 *
 * @param forceRefresh Bypasses the resolver's token cache. Set it when the downstream
 * server has rejected the current credential: a revoked or scope-invalidated token is
 * still inside its cached lifetime, so a cached read would hand back the same rejected
 * bearer instead of minting a replacement.
 */
export async function resolveOboToken(
  user: IUser,
  oboConfig: OboConfig,
  oboTokenResolver: OboTokenResolver,
  upstreamTokenProvider: UpstreamTokenProvider,
  identityContext?: AuthIdentityContext,
  forceRefresh = false,
): Promise<MCPOAuthTokens> {
  const liveTokens = await readUpstreamTokens(upstreamTokenProvider);
  const tokenInfo = buildUpstreamTokenInfo(user, liveTokens);

  if (!tokenInfo || !isOpenIDTokenValid(tokenInfo)) {
    logger.warn(
      `[OBO] No valid OpenID token available for OBO exchange (provider: ${user.provider}, hasOpenidId: ${!!user.openidId}, hasFederatedTokens: ${!!user.federatedTokens}, hadLiveSession: ${!!liveTokens})`,
    );
    throw new OboTokenResolutionError(
      'missing_upstream_token',
      'No valid OpenID access token is available for OBO exchange.',
    );
  }

  if (!tokenInfo.accessToken) {
    logger.warn('[OBO] OpenID token info present but access_token is missing');
    throw new OboTokenResolutionError(
      'missing_upstream_access_token',
      'The upstream OpenID access token is missing for OBO exchange.',
    );
  }

  /** The sign-in token that was exchanged last. */
  let assertion = tokenInfo.accessToken;
  const exchange = (accessToken: string, fromCache: boolean) =>
    oboTokenResolver(
      user,
      accessToken,
      oboConfig.target,
      fromCache,
      identityContext,
      oboConfig.mcpServer,
    );

  try {
    const response = await exchange(assertion, !forceRefresh).catch(async (error: unknown) => {
      if (!liveTokens || !isRefusedGrant(error)) throw error;
      const renewed = await replaceUpstreamToken(upstreamTokenProvider, assertion);
      if (!renewed) throw error;
      assertion = renewed;
      /** Nothing made from the renewed token has been rejected, so calls that wait share one. */
      return exchange(renewed, true);
    });

    if (!response?.access_token) {
      logger.warn('[OBO] Token exchange did not return an access token');
      throw new OboTokenResolutionError(
        'empty_exchange_response',
        'The identity provider returned no access token for the OBO exchange.',
      );
    }

    const now = Date.now();
    const expiresAt = getTokenExpiresAtMs({
      expiresAt: response.expires_at,
      expiresIn: response.expires_in,
      now,
    });

    /**
     * Preserving an elapsed expiry only helps if someone acts on it. `MCPManager.callTool` checks
     * the access token and nothing else before setting the Authorization header, so a credential
     * the IdP already declared spent would be sent downstream to fail there. Rejected here, where
     * the reason is still known, and retryably: the exchange itself worked, so another attempt
     * with a fresh grant can succeed.
     */
    const skewedExpiresAt = getSkewedTokenExpiresAtMs(expiresAt, now);
    if (skewedExpiresAt <= now) {
      logger.warn('[OBO] Token exchange returned a credential that is already expired');
      throw new OboTokenResolutionError(
        'exchange_failed',
        'The identity provider returned an already-expired token for the OBO exchange.',
        true,
      );
    }

    return {
      access_token: response.access_token,
      token_type: 'Bearer',
      obtained_at: now,
      expires_at: skewedExpiresAt,
    };
  } catch (error) {
    if (isAbortError(error)) throw error;
    /** The latter from a renewal, when the stored sign-in has ended too. */
    if (
      error instanceof OboTokenResolutionError ||
      error instanceof BackgroundSignInRequiredError
    ) {
      throw error;
    }

    const failureReason = getOboFailureReason(error);
    if (failureReason === 'empty_exchange_response') {
      logger.warn('[OBO] Token exchange did not return an access token');
      throw new OboTokenResolutionError(
        failureReason,
        'The identity provider returned no access token for the OBO exchange.',
        false,
        error,
      );
    }

    /** A provider may repeat the request in its answer, and with it the token of the sign-in. */
    logger.error(`[OBO] Failed to exchange token${nameRefusal(error)}`, {
      ...getSafeErrorMetadata(error),
      ...getProviderRefusal(error),
    });
    if (isInteractionRequired(error)) {
      throw new OboTokenResolutionError(
        'interaction_required',
        'Your organization asks for another step at sign-in. Please sign in again.',
        false,
        error,
      );
    }
    if (isRefusedGrant(error) && isGraphToken(assertion)) {
      throw new OboTokenResolutionError(
        'setup_required',
        "The sign-in token is not for LibreChat: OPENID_SCOPE lacks the scope of LibreChat's own API.",
        false,
        error,
      );
    }
    if (getSetupRefusal(error)) {
      throw new OboTokenResolutionError(
        'setup_required',
        typeof oboConfig.target === 'string'
          ? 'The identity provider gives no token for this server: consent is missing, or the name of the scope is wrong.'
          : 'The identity provider gives no token for this server: it does not allow the exchange, or the audience or scope is wrong.',
        false,
        error,
      );
    }
    const retryable = isRetryableOboExchangeError(error);
    throw new OboTokenResolutionError(
      'exchange_failed',
      retryable
        ? 'Temporary OBO token exchange failure.'
        : 'The identity provider rejected the OBO token exchange.',
      retryable,
      error,
    );
  }
}

/**
 * Re-evaluates whether the original author of a DB-stored OBO config still has
 * permission to configure OBO. The connection layer calls this before performing
 * an OBO token exchange so that retained configs fail closed if the author's role
 * is downgraded after the server was created.
 *
 * Returns true when the author's role grants `MCP_SERVERS.CONFIGURE_OBO`. Any of
 * the following degraded states return false (fail closed):
 *   - missing author id
 *   - user lookup miss / no role
 *   - role lookup miss
 *   - role missing the CONFIGURE_OBO bit
 */
export type GetUserRoleByAuthorId = (authorId: string) => Promise<string | null | undefined>;
type RolePermissions = Partial<{
  [K in keyof TRole['permissions']]: Partial<TRole['permissions'][K]>;
}>;

export type GetRolePermissions = (roleName: string) => Promise<RolePermissions | null | undefined>;

export async function isOboConfigStillTrusted({
  authorId,
  getUserRoleByAuthorId,
  getRolePermissions,
}: {
  authorId: string | undefined;
  getUserRoleByAuthorId: GetUserRoleByAuthorId;
  getRolePermissions: GetRolePermissions;
}): Promise<boolean> {
  if (!authorId) {
    return false;
  }
  let roleName: string | null | undefined;
  try {
    roleName = await getUserRoleByAuthorId(authorId);
  } catch (err) {
    logger.warn('[OBO] Failed to resolve author role for OBO trust check', err);
    return false;
  }
  if (!roleName) {
    return false;
  }
  let permissions: RolePermissions | null | undefined;
  try {
    permissions = await getRolePermissions(roleName);
  } catch (err) {
    logger.warn('[OBO] Failed to load role permissions for OBO trust check', err);
    return false;
  }
  return permissions?.[PermissionTypes.MCP_SERVERS]?.[Permissions.CONFIGURE_OBO] === true;
}

/**
 * Async predicate injected into MCP runtime to gate OBO exchanges per server.
 * Returns true when OBO is allowed for the given config, false to fail closed.
 *
 * The runtime passes `source`, `author`, and `dbId` so the implementation can
 * use the same `isUserSourced` semantics as the rest of the MCP layer (a
 * missing `source` field on a legacy cached config still falls back to
 * `dbId`-presence heuristics).
 */
export type OboTrustChecker = (config: {
  source?: string;
  author?: string;
  dbId?: string;
}) => Promise<boolean>;

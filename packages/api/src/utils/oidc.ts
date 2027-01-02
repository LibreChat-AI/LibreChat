import jwt from 'jsonwebtoken';
import { logger } from '@librechat/data-schemas';
import type { OIDCTokens, UserRecord } from '@librechat/data-schemas';
import { OPENID_EXPIRY_BUFFER_SECONDS } from '~/oauth/expiry';

export interface OpenIDTokenInfo {
  accessToken?: string;
  idToken?: string;
  expiresAt?: number;
  idTokenExpiresAt?: number;
  userId?: string;
  userEmail?: string;
  userName?: string;
  claims?: Record<string, unknown>;
}

function isFederatedTokens(obj: unknown): obj is OIDCTokens {
  if (!obj || typeof obj !== 'object') {
    return false;
  }
  return 'access_token' in obj || 'id_token' in obj || 'expires_at' in obj;
}

export const OPENID_TOKEN_FIELDS = [
  'ACCESS_TOKEN',
  'ID_TOKEN',
  'USER_ID',
  'USER_EMAIL',
  'USER_NAME',
  'EXPIRES_AT',
] as const;

export type OpenIDTokenField = (typeof OPENID_TOKEN_FIELDS)[number];

/**
 * Placeholder for Microsoft Graph API access token.
 * This placeholder is resolved asynchronously via OBO (On-Behalf-Of) flow
 * and requires special handling outside the synchronous processMCPEnv pipeline.
 */
export const GRAPH_TOKEN_PLACEHOLDER = '{{LIBRECHAT_GRAPH_ACCESS_TOKEN}}';

/**
 * The subset of OpenID placeholders that cannot resolve without a usable token
 * set. Identity metadata (`USER_ID`, `USER_EMAIL`, `USER_NAME`) comes from the
 * user document and `EXPIRES_AT` is only ever a hint, so those must keep their
 * pre-existing literal-then-strip behaviour when the token set is invalid
 * rather than raising re-auth. Non-global so `exec` stays stateless, and
 * unknown names are excluded so a typo stays literal and diagnosable.
 */
export const OPENID_CREDENTIAL_PLACEHOLDER_PATTERN: RegExp =
  /\{\{LIBRECHAT_OPENID_(?:ACCESS_TOKEN|ID_TOKEN|TOKEN)\}\}/;

/**
 * Whether a value names a credential LibreChat fills in for each user: an OpenID token, or the
 * Microsoft Graph token the OBO flow obtains. Identity and request placeholders are not.
 */
export function hasUserCredentialPlaceholder(value: string): boolean {
  return (
    OPENID_CREDENTIAL_PLACEHOLDER_PATTERN.test(value) || value.includes(GRAPH_TOKEN_PLACEHOLDER)
  );
}

/**
 * Default Microsoft Graph API scopes for OBO token exchange.
 * Can be overridden via GRAPH_API_SCOPES environment variable.
 */
export const DEFAULT_GRAPH_SCOPES = 'https://graph.microsoft.com/.default';

/** Claims consulted when deciding whether a verified JWT is an access token rather than an ID token. */
export interface JwtTypeClaims {
  aud?: string | string[];
  scp?: unknown;
  scope?: unknown;
  at_hash?: unknown;
  c_hash?: unknown;
}

/** The configured audiences a verified JWT is weighed against. */
export interface AccessTokenAudiences {
  /** Audiences that name a protected resource rather than the OIDC client. */
  resources?: ReadonlySet<string>;
  /** The OIDC client id, so an `aud` that still names it is not read as resource-bound. */
  clientId?: string;
}

/** RFC 9068 media type for a JWT access token, as it appears in the `typ` header (compared case-insensitively). */
const ACCESS_TOKEN_JWT_TYPES = new Set(['at+jwt', 'application/at+jwt']);

/**
 * Safely decodes and parses a base64url- or base64-encoded JWT segment (header or payload).
 * Returns undefined if decoding or JSON parsing fails.
 */
export function decodeJwtSegment<T = Record<string, unknown>>(
  segment: string | undefined,
): T | undefined {
  if (!segment) {
    return undefined;
  }
  try {
    const json = Buffer.from(segment, 'base64').toString('utf-8');
    return JSON.parse(json) as T;
  } catch {
    return undefined;
  }
}

function decodeJwtHeaderType(token: string): string | undefined {
  const header = decodeJwtSegment<{ typ?: unknown }>(token.split('.')[0]);
  return typeof header?.typ === 'string' ? header.typ.toLowerCase() : undefined;
}

function audienceList(aud: string | string[] | undefined): string[] {
  if (typeof aud === 'string') {
    return [aud];
  }
  return Array.isArray(aud) ? aud : [];
}

/**
 * Decides whether a verified bearer JWT is an OAuth 2.0 access token, so it may stand in for a
 * stored access token. Passing this strategy's audience check does not settle the question: an
 * OIDC ID token is minted for the client id and satisfies the same check, and using one as the
 * On-Behalf-Of assertion is rejected by the IdP (Entra answers `AADSTS240002`).
 *
 * Only two signals distinguish the two by specification rather than by provider convention:
 * - an RFC 9068 `at+jwt` header type, which is defined for access tokens alone;
 * - an `aud` that omits the OIDC client id, which OIDC Core §2 requires every ID token to carry,
 *   so a token without it cannot be an ID token for this deployment.
 *
 * Claim presence is deliberately not proof on its own. Providers add claims freely in both
 * directions — Keycloak has emitted `nonce` and `auth_time` in access tokens, and maps `scope`
 * into ID tokens — so `scp`/`scope` only qualifies a token whose audience has already ruled out
 * an ID token. While the client id is in `aud` the token may be either, and it fails closed.
 *
 * `at_hash` and `c_hash` veto regardless, since they exist only to bind an ID token to its
 * companion access token or code.
 */
export function isAccessTokenJwt(
  token: string | undefined,
  claims: JwtTypeClaims | undefined,
  audiences?: AccessTokenAudiences,
): boolean {
  if (!token || !claims) {
    return false;
  }

  if (claims.at_hash != null || claims.c_hash != null) {
    return false;
  }

  const headerType = decodeJwtHeaderType(token);
  if (headerType != null && ACCESS_TOKEN_JWT_TYPES.has(headerType)) {
    return true;
  }

  /** Without a configured client id the audience can rule nothing out, so nothing but `at+jwt` qualifies */
  if (audiences?.clientId == null) {
    return false;
  }

  const tokenAudiences = audienceList(claims.aud);
  if (tokenAudiences.includes(audiences.clientId)) {
    return false;
  }

  if (audiences.resources?.size) {
    if (tokenAudiences.some((audience) => audiences.resources!.has(audience))) {
      return true;
    }
  }

  return claims.scp != null || claims.scope != null;
}

/** The claims of a verified JWT that say which kind of token it is. */
export interface TokenKindClaims extends JwtTypeClaims {
  token_use?: unknown;
  typ?: unknown;
  azp?: unknown;
  appid?: unknown;
  client_id?: unknown;
  cid?: unknown;
  idtyp?: unknown;
  tid?: unknown;
  ver?: unknown;
}

/** What marks a JWT as an ID token. `client or scope claim` stands for the absence of both. */
export type IdTokenSign = 'token_use' | 'typ' | 'at_hash' | 'c_hash' | 'client or scope claim';

/** Claims that name the client a token was issued to, or what it may do. */
const ACCESS_CLAIMS = [
  'azp',
  'appid',
  'client_id',
  'cid',
  'scp',
  'scope',
  'idtyp',
] as const satisfies readonly (keyof TokenKindClaims)[];

/** Payload `typ` values Keycloak writes into its access tokens. */
const ACCESS_PAYLOAD_TYPES = new Set<unknown>(['Bearer', 'DPoP']);

const isEntraToken = ({ tid, ver }: TokenKindClaims): boolean =>
  tid != null && (ver === '1.0' || ver === '2.0');

/**
 * The sign that a verified JWT is an ID token, or `undefined` when it has none. This is the
 * counterpart of {@link isAccessTokenJwt}: that one wants proof of an access token, this one
 * wants a reason to refuse, so an access token of an unknown shape passes.
 *
 * Signs that only ID tokens carry come first and outweigh anything that speaks for an access
 * token. The absence of every client and scope claim counts only where an ID token is possible:
 * for a token issued to the login app (`clientId`), and for Entra ID, whose access tokens always
 * name their client in `azp` or `appid`.
 *
 * `nonce` and `roles` decide nothing: Keycloak has written `nonce` into access tokens, and Entra
 * ID writes `roles` into both kinds.
 */
export function findIdTokenSign(
  token: string,
  claims: TokenKindClaims,
  clientId?: string,
): IdTokenSign | undefined {
  if (claims.token_use != null && claims.token_use !== 'access') return 'token_use';
  if (claims.typ === 'ID') return 'typ';
  if (claims.at_hash != null) return 'at_hash';
  if (claims.c_hash != null) return 'c_hash';

  if (claims.token_use === 'access' || ACCESS_PAYLOAD_TYPES.has(claims.typ)) return undefined;
  const headerType = decodeJwtHeaderType(token);
  if (headerType != null && ACCESS_TOKEN_JWT_TYPES.has(headerType)) return undefined;

  if (ACCESS_CLAIMS.some((claim) => claims[claim] != null)) return undefined;
  const isForLogin = clientId ? audienceList(claims.aud).includes(clientId) : false;
  return isForLogin || isEntraToken(claims) ? 'client or scope claim' : undefined;
}

/** The entries of a comma-separated `OPENID_AUDIENCE` value, trimmed, without empty ones. */
function parseOpenIDAudiences(audience?: string): string[] {
  return (audience ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
}

/** Every audience the OpenID bearer verifier accepts: the client id plus each `OPENID_AUDIENCE` entry. */
export function getOpenIDBearerAudiences(clientId?: string, audience?: string): string[] {
  const configured = parseOpenIDAudiences(audience);
  return [...new Set([clientId, ...configured].filter((value): value is string => Boolean(value)))];
}

/** Access-token role claims are trusted only for an explicitly accepted resource audience. */
export function hasOpenIDRoleAudience(
  claims: unknown,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const configured = env.OPENID_ROLE_TOKEN_AUDIENCE || env.OPENID_AUDIENCE || env.OPENID_CLIENT_ID;
  const audiences = parseOpenIDAudiences(configured);
  if (!audiences.length) {
    return false;
  }
  const aud = claims && typeof claims === 'object' && 'aud' in claims ? claims.aud : undefined;
  if (typeof aud === 'string') {
    return audiences.includes(aud);
  }
  return (
    Array.isArray(aud) &&
    aud.some((value) => typeof value === 'string' && audiences.includes(value))
  );
}

/** Decodes a role source, but never exposes claims from an access token for another audience. */
export function getOpenIDRoleSource(
  kind: string | undefined,
  label: string,
  tokens: { access_token?: string; id_token?: string },
  userinfo: object,
  decode: (token: string | undefined) => object | null,
): object | null {
  if (kind === 'userinfo') return userinfo;
  if (kind === 'id') return decode(tokens.id_token);
  if (kind === 'access') {
    const claims = decode(tokens.access_token);
    if (hasOpenIDRoleAudience(claims)) return claims;
    logger.warn(`[openidStrategy] ${label} access token audience mismatch; skipping role claims`);
    return null;
  }
  logger.error(
    `[openidStrategy] Invalid ${label} token kind: ${kind}. Must be one of 'access', 'id', or 'userinfo'.`,
  );
  throw new Error(`Invalid ${label} token kind`);
}

/** Skip the required-role check only when no role is configured. */
export function getOpenIDRequiredRoleSource(
  role: string | undefined,
  kind: string | undefined,
  tokens: { access_token?: string; id_token?: string },
  userinfo: object,
  decode: (token: string | undefined) => object | null,
): object | null | undefined {
  if (!role) return undefined;
  return getOpenIDRoleSource(kind, 'required role', tokens, userinfo, decode);
}

/** Only server-side session data may provide an ID token on bearer reuse. */
export function selectOpenIDSessionTokens(
  session: { accessToken?: string; idToken?: string; refreshToken?: string } | undefined,
  cookies: { openid_access_token?: string; refreshToken?: string },
): { accessToken?: string; idToken?: string; refreshToken?: string } {
  return {
    accessToken: session?.accessToken || cookies.openid_access_token,
    idToken: session?.idToken,
    refreshToken: session?.refreshToken || cookies.refreshToken,
  };
}

/** The `audience` an OpenID authorization request asks for: the first `OPENID_AUDIENCE` entry. */
export function getOpenIDAuthorizationAudience(audience?: string): string | undefined {
  return parseOpenIDAudiences(audience)[0];
}

function decodeJwtClaims(token: string): jwt.JwtPayload | undefined {
  const decoded = jwt.decode(token);
  return decoded && typeof decoded === 'object' ? decoded : undefined;
}

/**
 * Whether claims name an audience the OpenID bearer verifier accepts. An access token minted for
 * another resource (Entra issues Microsoft Graph tokens to sign-in clients by default) is still
 * time-valid, yet the verifier rejects it, so handing it out as the app token makes every protected
 * request answer 401 and the client refresh in a loop. With no configured audience the verifier
 * checks none, and neither does this.
 */
export function hasOpenIDBearerAudience(
  claims: JwtTypeClaims | undefined,
  audiences: readonly string[],
): boolean {
  if (!audiences.length) {
    return true;
  }
  return audienceList(claims?.aud).some((audience) => audiences.includes(audience));
}

/**
 * The access token as the app auth fallback, unless it is a JWT whose `aud` provably names none of
 * the verifier's audiences. Opaque tokens keep the legacy fallback, since nothing can be read from them.
 */
export function getOpenIDAppAccessToken(
  accessToken: string | undefined,
  audiences: readonly string[],
): string | undefined {
  if (!accessToken) {
    return undefined;
  }
  const claims = decodeJwtClaims(accessToken);
  if (!claims || hasOpenIDBearerAudience(claims, audiences)) {
    return accessToken;
  }
  return undefined;
}

export type ReusableOpenIDBearer = { token: string; type: 'id_token' | 'access_token' };

/**
 * Picks a cached session token the app can hand out again without an IdP refresh: the ID token,
 * then the access token, each only while it outlives `expiryBufferSeconds`. The access token also
 * has to carry an audience the bearer verifier accepts; otherwise the caller refreshes instead.
 * Decode only: the tokens come from the trusted server-side session.
 */
export function selectReusableOpenIDBearer(
  tokens: { idToken?: string; accessToken?: string } | undefined,
  options: { audiences: readonly string[]; expiryBufferSeconds: number; nowSeconds?: number },
): ReusableOpenIDBearer | null {
  const now = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  const candidates: ReusableOpenIDBearer[] = [];
  if (tokens?.idToken) {
    candidates.push({ token: tokens.idToken, type: 'id_token' });
  }
  if (tokens?.accessToken) {
    candidates.push({ token: tokens.accessToken, type: 'access_token' });
  }

  for (const candidate of candidates) {
    const claims = decodeJwtClaims(candidate.token);
    if (typeof claims?.exp !== 'number' || claims.exp <= now + options.expiryBufferSeconds) {
      continue;
    }
    if (candidate.type === 'access_token' && !hasOpenIDBearerAudience(claims, options.audiences)) {
      continue;
    }
    return candidate;
  }

  return null;
}

/**
 * Signals that the stored OpenID credentials cannot satisfy a placeholder, so the user must
 * re-authenticate. `ErrorController` maps this to a 401, and `statusCode` additionally lets
 * status-reading callers (the agent generation path's `getInitializationFailure`) answer 401
 * instead of a bare 500. Deliberately carries no `body`, so the structural `isCustomError`
 * guard cannot capture it ahead of the explicit mapping.
 */
export class OpenIDReauthRequiredError extends Error {
  readonly statusCode: 401 | 403 = 401;

  constructor(message: string) {
    super(message);
    this.name = 'OpenIDReauthRequiredError';
  }
}

const refusals = new WeakMap<object, Error>();

/**
 * Stands in `federatedTokens` for a run whose user has no sign-in to use. Whatever needs the token
 * throws `error`, and a run in which nothing does goes on. It stays with copies of the user.
 */
export function refuseTokens(error: Error): OIDCTokens {
  const none: OIDCTokens = { access_token: '' };
  refusals.set(none, error);
  return none;
}

/** Why this user's token cannot be used, where that was said beforehand. */
export function getTokenRefusal(user?: { federatedTokens?: object } | null): Error | undefined {
  return user?.federatedTokens && refusals.get(user.federatedTokens);
}

/**
 * Sends a 401 `invalid_token` response when `error` is an `OpenIDReauthRequiredError`.
 * Returns `true` when the error was recognized as an OpenID reauthentication failure.
 */
export function sendOpenIDReauthResponse(
  error: unknown,
  res: { headersSent: boolean; status: (code: number) => { json: (body: unknown) => unknown } },
): boolean {
  if (!(error instanceof OpenIDReauthRequiredError)) {
    return false;
  }
  logger.warn('OpenID re-authentication required: ' + error.message);
  if (!res.headersSent) {
    res.status(401).json({ error: 'invalid_token', message: error.message });
  }
  return true;
}

export function extractOpenIDTokenInfo(
  user: (Partial<UserRecord> & { id?: string }) | null | undefined,
): OpenIDTokenInfo | null {
  if (!user) {
    return null;
  }

  try {
    if (user.provider !== 'openid' && !user.openidId) {
      return null;
    }

    const tokenInfo: OpenIDTokenInfo = {};

    const federated = user.federatedTokens;
    const openid = user.openidTokens;

    if (federated && isFederatedTokens(federated)) {
      logger.debug('[extractOpenIDTokenInfo] Found federatedTokens:', {
        has_access_token: !!federated.access_token,
        has_id_token: !!federated.id_token,
        has_refresh_token: !!federated.refresh_token,
        expires_at: federated.expires_at,
      });
      tokenInfo.accessToken = federated.access_token;
      tokenInfo.idToken = federated.id_token;
      tokenInfo.expiresAt = federated.expires_at;
    } else if (openid && isFederatedTokens(openid)) {
      logger.debug('[extractOpenIDTokenInfo] Found openidTokens');
      tokenInfo.accessToken = openid.access_token;
      tokenInfo.idToken = openid.id_token;
      tokenInfo.expiresAt = openid.expires_at;
    }

    tokenInfo.userId = user.openidId || user.id;
    tokenInfo.userEmail = user.email;
    tokenInfo.userName = user.name || user.username;

    if (tokenInfo.idToken) {
      try {
        const payload = decodeJwtSegment<Record<string, unknown>>(tokenInfo.idToken.split('.')[1]);
        if (payload) {
          tokenInfo.claims = payload;

          if (typeof payload.exp === 'number') {
            tokenInfo.idTokenExpiresAt = payload.exp;
          }
        }
      } catch (jwtError) {
        logger.warn('Could not parse ID token claims:', jwtError);
      }
    }

    return tokenInfo;
  } catch (error) {
    logger.error('Error extracting OpenID token info:', error);
    return null;
  }
}

/** Advisory freshness check, not a security boundary: the ID token signature is not verified here. `exp` is REQUIRED in an ID token, so a missing value means the token is malformed or unparseable and fails closed. */
export function isIdTokenCurrent(tokenInfo: OpenIDTokenInfo | null): boolean {
  if (tokenInfo?.idTokenExpiresAt == null) {
    return false;
  }
  return Math.floor(Date.now() / 1000) < tokenInfo.idTokenExpiresAt - OPENID_EXPIRY_BUFFER_SECONDS;
}

export function isOpenIDTokenValid(tokenInfo: OpenIDTokenInfo | null): boolean {
  if (!tokenInfo || !tokenInfo.accessToken) {
    return false;
  }

  if (tokenInfo.expiresAt != null) {
    const now = Math.floor(Date.now() / 1000);
    if (now >= tokenInfo.expiresAt - OPENID_EXPIRY_BUFFER_SECONDS) {
      logger.warn('OpenID token has expired');
      return false;
    }
  }

  return true;
}

/**
 * @param fields Restricts which placeholders may resolve. Callers holding a token set whose
 * access token is unusable pass `['ID_TOKEN']`, so the ID token resolves on its own expiry while
 * every other placeholder keeps its literal-then-strip behaviour.
 */
export function processOpenIDPlaceholders(
  value: string,
  tokenInfo: OpenIDTokenInfo | null,
  fields: readonly OpenIDTokenField[] = OPENID_TOKEN_FIELDS,
): string {
  if (!tokenInfo || typeof value !== 'string') {
    return value;
  }

  let processedValue = value;

  for (const field of fields) {
    const placeholder = `{{LIBRECHAT_OPENID_${field}}}`;
    if (!processedValue.includes(placeholder)) {
      continue;
    }

    let replacementValue = '';

    switch (field) {
      case 'ACCESS_TOKEN':
        replacementValue = tokenInfo.accessToken || '';
        break;
      case 'ID_TOKEN':
        if (!tokenInfo.idToken || !isIdTokenCurrent(tokenInfo)) {
          logger.warn('OpenID ID token is expired or unavailable; re-authentication is required');
          throw new OpenIDReauthRequiredError(
            'OpenID ID token is expired or unavailable; re-authentication is required to resolve {{LIBRECHAT_OPENID_ID_TOKEN}}',
          );
        }
        replacementValue = tokenInfo.idToken;
        break;
      case 'USER_ID':
        replacementValue = tokenInfo.userId || '';
        break;
      case 'USER_EMAIL':
        replacementValue = tokenInfo.userEmail || '';
        break;
      case 'USER_NAME':
        replacementValue = tokenInfo.userName || '';
        break;
      case 'EXPIRES_AT':
        /** The stored token-set expires_at only: the ID token exp never stands in for it */
        replacementValue = tokenInfo.expiresAt != null ? String(tokenInfo.expiresAt) : '';
        break;
    }

    processedValue = processedValue.replace(new RegExp(placeholder, 'g'), () => replacementValue);
  }

  const genericPlaceholder = '{{LIBRECHAT_OPENID_TOKEN}}';
  if (fields.includes('ACCESS_TOKEN') && processedValue.includes(genericPlaceholder)) {
    const replacementValue = tokenInfo.accessToken || '';
    processedValue = processedValue.replace(
      new RegExp(genericPlaceholder, 'g'),
      () => replacementValue,
    );
  }

  return processedValue;
}

export interface ExtractedSubClaim {
  sub: string | null;
  error?: string;
}

/**
 * Extracts the OpenID 'sub' claim from a JWT access token.
 * Used for exposing the identity provider's user identifier in cookies for callbacks (e.g. 3LO).
 */
export function extractSubFromAccessToken(accessToken: string | undefined): ExtractedSubClaim {
  if (!accessToken) {
    logger.debug('[extractSubFromAccessToken] No access token provided');
    return { sub: null, error: 'No access token provided' };
  }

  const parts = accessToken.split('.');
  if (parts.length !== 3) {
    logger.debug('[extractSubFromAccessToken] Invalid JWT format');
    return { sub: null, error: 'Invalid JWT format' };
  }

  const payload = decodeJwtSegment<{ sub?: unknown }>(parts[1]);
  if (!payload) {
    logger.debug('[extractSubFromAccessToken] Failed to decode access token payload');
    return { sub: null, error: 'Failed to decode access token' };
  }

  if (typeof payload.sub !== 'string' || !payload.sub) {
    logger.debug('[extractSubFromAccessToken] No sub claim in access token');
    return { sub: null, error: 'No sub claim in access token' };
  }

  logger.debug(`[extractSubFromAccessToken] Successfully extracted sub claim: ${payload.sub}`);
  return { sub: payload.sub };
}

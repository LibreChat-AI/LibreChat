import { OAuthError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { getSafeErrorMetadata } from '~/utils/errors';
import { isInvalidClientMessage } from '~/mcp/utils';
import { IssuerError } from './issuer';

export const OAUTH_ERROR_CODES = [
  'invalid_client',
  'unauthorized_client',
  'invalid_grant',
  'invalid_request',
  'invalid_scope',
  'invalid_target',
  'access_denied',
  'unsupported_grant_type',
  'server_error',
  'temporarily_unavailable',
] as const;

export type OAuthErrorCode = (typeof OAUTH_ERROR_CODES)[number];

const OAUTH_ERROR_CODE_SET: ReadonlySet<string> = new Set(OAUTH_ERROR_CODES);

const OAUTH_ERROR_CODE_SYMBOL = Symbol.for('librechat.mcp.oauthErrorCode');

type SafeOAuthError = Error & {
  [OAUTH_ERROR_CODE_SYMBOL]?: OAuthErrorCode;
};

/** Allowlist a raw OAuth error code string (such as a provider callback `error` parameter). */
export function normalizeOAuthErrorCode(value: unknown): OAuthErrorCode | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const normalized = value.trim().toLowerCase();
  return OAUTH_ERROR_CODE_SET.has(normalized) ? (normalized as OAuthErrorCode) : undefined;
}

function classifyOAuthError(error: unknown): OAuthErrorCode | undefined {
  const text = error instanceof Error ? error.message.toLowerCase() : '';
  const sdkCode =
    error instanceof OAuthError ? normalizeOAuthErrorCode(error.errorCode) : undefined;
  return isInvalidClientMessage(text)
    ? 'invalid_client'
    : (sdkCode ?? OAUTH_ERROR_CODES.find((code) => text.includes(code)));
}

/** Read an allowlisted OAuth error code carried by a safe OAuth error or SDK `OAuthError`. */
export function getSafeOAuthErrorCode(error: unknown): OAuthErrorCode | undefined {
  if (error == null || typeof error !== 'object') {
    return undefined;
  }
  const tagged = (error as SafeOAuthError)[OAUTH_ERROR_CODE_SYMBOL];
  if (tagged !== undefined) {
    return normalizeOAuthErrorCode(tagged);
  }
  if (error instanceof OAuthError) {
    const text = error.message.toLowerCase();
    return isInvalidClientMessage(text)
      ? 'invalid_client'
      : normalizeOAuthErrorCode(error.errorCode);
  }
  return undefined;
}

/**
 * Why a sign-in failed, as its flow keeps it: a code or this one sentence, never the text of the
 * error, which may name the server.
 */
export function getSignInFailure(error: unknown): string {
  if (error instanceof IssuerError) return error.code;
  return getSafeOAuthErrorCode(error) ?? 'OAuth callback failed';
}

/**
 * Whether a refresh was refused because the grant expired or was revoked, which a new sign-in
 * settles. Not when the answer also names another error or blames the client: that is a fault of
 * the setup.
 */
export function isExpiredGrantMessage(message: string): boolean {
  const text = message.toLowerCase();
  return (
    !isInvalidClientMessage(text) &&
    OAUTH_ERROR_CODES.every((code) => text.includes(code) === (code === 'invalid_grant'))
  );
}

/** Keep recovery codes without propagating provider text, payloads, or causes. */
export function getSafeOAuthError(error: unknown, message: string): Error {
  const code = classifyOAuthError(error);
  const safeError: SafeOAuthError = Object.assign(
    new Error(code ? `${message} (${code})` : message),
    getSafeErrorMetadata(error),
  );
  if (code) {
    safeError[OAUTH_ERROR_CODE_SYMBOL] = code;
  }
  return safeError;
}

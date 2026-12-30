import type { Logger } from 'winston';
import type { RunGrantFailure } from '~/agents/authority/contract';
import { failureFixtures } from '~/agents/authority/failures';
/**
 * MCP-specific error classes
 */
import {
  SdkError,
  SseError,
  SdkErrorCode,
  SdkHttpError,
  ProtocolError,
  UnauthorizedError,
  InsufficientScopeError,
} from '@modelcontextprotocol/client';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { OpenIDReauthRequiredError } from '~/utils/oidc';
import { OboTokenResolutionError } from './oauth/obo';
import { isMCPQuestion } from './questions';
import { BackgroundSignInUnavailableError } from '~/auth/background/errors';
import { isOwnedAbortError } from '~/utils/errors';

/** These outcomes must reach the owning run instead of hiding a tool during discovery. */
export function isMCPInitializationError(error: unknown, signal?: AbortSignal): boolean {
  return (
    isOwnedAbortError(error, signal) ||
    error instanceof ScheduledMCPBearerError ||
    error instanceof MCPAuthenticationRejectedError ||
    error instanceof MCPAuthenticationRefreshError ||
    error instanceof OboTokenResolutionError ||
    error instanceof OpenIDReauthRequiredError ||
    error instanceof BackgroundSignInUnavailableError
  );
}

const OPENID_REAUTH_MESSAGE =
  'Your sign-in session expired and could not be refreshed. Please sign in again.';

/**
 * A browser bearer can outlive the session that supplies OBO's upstream token. When that session
 * cannot be refreshed, a 401 lets the client refresh it and retry instead of a 500 that leaves the
 * server disconnected until a reload. A temporary refresh failure stays a server error.
 */
export function toOpenIDReauthError(error: unknown): OpenIDReauthRequiredError | undefined {
  if (
    !(error instanceof OboTokenResolutionError) ||
    error.reason !== 'session_refresh_failed' ||
    error.retryable
  ) {
    return undefined;
  }
  const reauthError = new OpenIDReauthRequiredError(OPENID_REAUTH_MESSAGE);
  reauthError.cause = error;
  return reauthError;
}

export const MCPErrorCodes = {
  DOMAIN_NOT_ALLOWED: 'MCP_DOMAIN_NOT_ALLOWED',
  INSPECTION_FAILED: 'MCP_INSPECTION_FAILED',
  OAUTH_SECRET_REENTRY_REQUIRED: 'MCP_OAUTH_SECRET_REENTRY_REQUIRED',
  API_KEY_REENTRY_REQUIRED: 'MCP_API_KEY_REENTRY_REQUIRED',
  AUTHENTICATION_REJECTED: 'MCP_AUTHENTICATION_REJECTED',
  AUTHENTICATION_REFRESH_FAILED: 'MCP_AUTHENTICATION_REFRESH_FAILED',
  /** The sign-in works, but an administrator has to correct what it is used for. */
  SETUP_REQUIRED: 'MCP_SETUP_REQUIRED',
} as const;

export type MCPErrorCode = (typeof MCPErrorCodes)[keyof typeof MCPErrorCodes];

interface OAuthErrorLike {
  code?: number;
  status?: number;
  statusCode?: number;
  message?: string;
}

/** A JSON-RPC tool error is never evidence that the MCP transport rejected its bearer. */
export function isMCPTransportAuthenticationError(error: unknown): boolean {
  if (!error || typeof error !== 'object' || error instanceof McpError) {
    return false;
  }
  if (error instanceof UnauthorizedError) {
    return true;
  }
  const candidate = error as OAuthErrorLike;
  const status = candidate.status ?? candidate.statusCode ?? getHttpStatus(error);
  return status === 401 || status === 403;
}

function retryAfterMessage(value: string | null): string {
  if (!value) return '';
  if (/^\d+$/.test(value)) {
    const seconds = Number(value);
    if (!Number.isSafeInteger(seconds)) return '';
    return ` The server requested a wait of ${seconds} second${seconds === 1 ? '' : 's'}.`;
  }
  // Date.parse accepts partial dates and arbitrary trailing text. Only disclose a canonical date.
  const date = new Date(value);
  if (!Number.isFinite(date.getTime()) || date.toUTCString() !== value) return '';
  return ` The server requested a wait until ${date.toUTCString()}.`;
}

export class MCPToolRateLimitError extends Error {
  readonly errorKind = 'environment';

  constructor(retryAfter: string | null) {
    super(`MCP server rate limit reached (HTTP 429).${retryAfterMessage(retryAfter)}`);
    this.name = 'MCPToolRateLimitError';
  }
}

/** These errors already carry the message intended for the agent. */
export function isMCPToolFailure(error: unknown): boolean {
  return (
    isMCPQuestion(error) ||
    error instanceof MCPToolRateLimitError ||
    error instanceof MCPAuthenticationRefreshError ||
    error instanceof MCPAuthenticationRejectedError
  );
}

/**
 * Logs why a tool call ended and says whether the person stopped it. A Stop aborts every open call
 * at once, and a question of the server ends one on purpose, so neither may reach the error log. The
 * error has to look like an abort as well: a permission, sign-in or upstream failure can reject in
 * the same tick as the Stop and must stay visible.
 */
export function logMCPCallEnd({
  error,
  label,
  logger,
  signal,
}: {
  error: unknown;
  /** Names the server, the tool and the user. */
  label: string;
  logger: Pick<Logger, 'debug' | 'error'>;
  signal?: AbortSignal;
}): boolean {
  if (isOwnedAbortError(error, signal)) {
    logger.debug(`${label} Tool call cancelled by user abort`);
    return true;
  }
  if (!isMCPQuestion(error)) logger.error(`${label} Error calling MCP tool:`, error);
  return false;
}

/** Preserves the actual HTTP status before legacy SSE reduces a failed POST to plain text. */
export class MCPTransportAuthenticationError extends Error {
  constructor(public readonly status: 401 | 403) {
    super(`MCP transport rejected authentication (HTTP ${status})`);
    this.name = 'MCPTransportAuthenticationError';
  }
}

/** The HTTP status an error of the SDK's transports carries. A failed SSE message carries none. */
export function getHttpStatus(error: unknown): number | undefined {
  if (error instanceof SdkHttpError) return error.status;
  return error instanceof SseError ? error.code : undefined;
}

/** `HeaderMismatch` of protocol revision 2026-07-28, which the SDK does not name for clients. */
const HEADER_MISMATCH = -32020;

const UNANSWERED_QUESTION =
  'The server needs an answer from the person before it goes on, which LibreChat does not support yet.';

const isQuestion = (data: unknown): boolean =>
  typeof data === 'object' &&
  data !== null &&
  'resultType' in data &&
  data.resultType === 'input_required';

/**
 * The SDK's errors as the rest of LibreChat knows them: a refused, lost or timed out request is an
 * `McpError` with its JSON-RPC number, and a 403 that asks for more scope keeps its status.
 */
export function toMCPError(error: unknown): unknown {
  if (error instanceof InsufficientScopeError) return new MCPTransportAuthenticationError(403);
  if (error instanceof ProtocolError) return new McpError(error.code, error.message, error.data);
  if (!(error instanceof SdkError)) return error;
  if (error.code === SdkErrorCode.RequestTimeout) {
    return new McpError(ErrorCode.RequestTimeout, error.message, error.data);
  }
  if (error.code === SdkErrorCode.ConnectionClosed) {
    return new McpError(ErrorCode.ConnectionClosed, error.message, error.data);
  }
  if (error.code === SdkErrorCode.UnsupportedResultType && isQuestion(error.data)) {
    return new McpError(ErrorCode.InvalidRequest, UNANSWERED_QUESTION, error.data);
  }
  if (error.code === SdkErrorCode.EraNegotiationFailed) {
    const { cause } = error;
    // Undici may end a silent discovery request before the SDK's probe timer fires.
    const timedOut =
      cause instanceof TypeError &&
      cause.cause instanceof Error &&
      'code' in cause.cause &&
      cause.cause.code === 'UND_ERR_HEADERS_TIMEOUT';
    const isAnswer = cause instanceof SdkError || cause instanceof SyntaxError || timedOut;
    return cause instanceof Error && !isAnswer ? cause : error;
  }
  return error;
}

/** Whether a server failed at the question for its protocol revision, as an older one may. */
export function isRevisionUnanswered(error: unknown): boolean {
  if (error instanceof McpError) return error.code === ErrorCode.RequestTimeout;
  return error instanceof SdkError && error.code === SdkErrorCode.EraNegotiationFailed;
}

/** The server refused a request because its headers do not repeat what the body says. */
export const isHeaderMismatch = (error: unknown): boolean =>
  error instanceof McpError && error.code === HEADER_MISMATCH;

/** The SDK reports a failed SSE message only in its own prefix, ahead of what the server wrote. */
const SSE_MESSAGE_STATUS_PATTERN = /^Error POSTing to endpoint \(HTTP (\d{3})\)/;

/**
 * The HTTP status the MCP server answered with, when the transport gives one. Never read from the
 * server's text, and unset for LibreChat's own errors that carry a status.
 */
function getMCPServerStatus(error: unknown): number | undefined {
  if (error instanceof SdkHttpError || error instanceof SseError) {
    const status = getHttpStatus(error);
    return status != null && status >= 400 ? status : undefined;
  }
  if (error instanceof MCPTransportAuthenticationError) {
    return error.status;
  }
  const status =
    error instanceof Error ? SSE_MESSAGE_STATUS_PATTERN.exec(error.message)?.[1] : null;
  return status != null ? Number(status) : undefined;
}

/** Whether the MCP server itself answered 401 or 403. */
export function isMCPServerRefusal(error: unknown): boolean {
  const status = getMCPServerStatus(error);
  return status === 401 || status === 403;
}

/**
 * Whether a failure reads like a missing sign-in. The text only decides when the server's status
 * allows it: a 500 that quotes an upstream 401 is a server failure. Another 4xx can still be the
 * challenge of a server that signs in, but not of one known to have no sign-in.
 */
export function readsAsMCPSignIn(error: unknown, requiresOAuth?: boolean): boolean {
  const status = getMCPServerStatus(error);
  if (
    status != null &&
    (status >= 500 || (requiresOAuth === false && !isMCPServerRefusal(error)))
  ) {
    return false;
  }
  const message = (error as OAuthErrorLike | null | undefined)?.message;
  return typeof message === 'string' && /OAuth|authentication|401/.test(message);
}

/** Whether the server itself asked for a sign-in (401). A 403 or any other answer does not. */
export function isSignInChallenge(error: unknown): boolean {
  if (getMCPServerStatus(error) === 401) {
    return true;
  }
  const { status, statusCode } = (error ?? {}) as OAuthErrorLike;
  return isMCPTransportAuthenticationError(error) && (status ?? statusCode) === 401;
}

const OAUTH_HTTP_STATUS_PATTERN =
  /(?:\bhttp\s+(?:401|403)\b|\bnon-2\d\d\s+status\s+code\s*\((?:401|403)\)|^(?:error:\s*)?(?:401|403)\b|\bunauthorized\s*\(\s*401\s*\)|\bforbidden\s*\(\s*403\s*\))/i;
const MISSING_AUTHORIZATION_PATTERN = /\bno authorization (?:headers?|values?)\b/i;

/** Detects HTTP authentication failures and OAuth protocol errors without matching unrelated IDs. */
export function isOAuthAuthenticationError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }

  const candidate = error as OAuthErrorLike;
  if (
    [candidate.status, candidate.statusCode, candidate.code].some(
      (status) => status === 401 || status === 403,
    )
  ) {
    return true;
  }

  /** A server failure is not a rejected credential, whatever its text quotes. */
  if ((getMCPServerStatus(error) ?? 0) >= 500 || typeof candidate.message !== 'string') {
    return false;
  }

  const message = candidate.message.toLowerCase();
  return (
    OAUTH_HTTP_STATUS_PATTERN.test(message) ||
    message.includes('invalid_token') ||
    message.includes('invalid_grant') ||
    message.includes('insufficient_scope') ||
    message.includes('authentication required') ||
    MISSING_AUTHORIZATION_PATTERN.test(message)
  );
}

/** OAuth handling stopped on purpose: the user has to authorize, and the connection returns early. */
export class MCPOAuthDeferredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MCPOAuthDeferredError';
  }
}

/** A connection that ended waiting on the user's authorization rather than on a server failure. */
export function isAuthorizationRequired(error: unknown): boolean {
  return (
    error instanceof MCPOAuthDeferredError ||
    isOAuthAuthenticationError(error) ||
    isMCPTransportAuthenticationError(error)
  );
}

/** The SDK's wording when the standalone `GET` SSE stream could not be opened. */
const SDK_SSE_OPEN_FAILED = 'Failed to open SSE stream';

/**
 * A `409` opening the standalone `GET` SSE stream means the server still has the previous
 * stream mapped to our session. The spec allows only one such stream per session, and the
 * server drops its mapping from the response stream's cancel callback — which never runs when
 * the connection dies at a proxy instead of at the client, leaving the server holding a stream
 * no one is reading.
 *
 * Retrying cannot clear it: every `GET` carrying that session id conflicts for the same reason.
 * Only a transport rebuild does, because the teardown `DELETE` drops the server's session along
 * with the stream it leaked.
 */
export function isStandaloneSseConflict(error: unknown): boolean {
  return (
    error instanceof SdkHttpError &&
    error.status === 409 &&
    error.message.includes(SDK_SSE_OPEN_FAILED)
  );
}

/** Rejections of the request that would have opened an SSE stream, before any response arrived. */
const sseOpenRejections = new WeakSet<object>();

/**
 * Records that `error` is the network rejecting a Streamable HTTP `GET`. The error keeps its
 * identity, so every other classifier still sees it as it was thrown.
 */
export function markSseOpenRejection(error: unknown): void {
  if (error != null && typeof error === 'object') {
    sseOpenRejections.add(error);
  }
}

/**
 * Whether a Streamable HTTP SSE stream could not be opened: the `GET` was rejected outright, or
 * answered with a status the SDK reports as a failure to open the stream.
 *
 * The stream is optional — requests and their responses travel over `POST` — so this alone says
 * nothing about the session. A status that does (`400`/`404` for a lost session, `409` for a
 * stale stream, `401`/`403`) is the caller's to recognize first.
 */
export function isSseOpenFailure(error: unknown): boolean {
  if (error == null || typeof error !== 'object') {
    return false;
  }
  return (
    sseOpenRejections.has(error) ||
    (error instanceof SdkHttpError && error.message.includes(SDK_SSE_OPEN_FAILED))
  );
}

export interface SSEErrorDetails {
  message: string;
  code?: number;
  isProxyHint: boolean;
  isTransient: boolean;
}

/**
 * Extracts a meaningful error message from SSE transport errors.
 * The MCP SDK's SSEClientTransport can produce "SSE error: undefined" when the
 * underlying eventsource library encounters connection issues without a specific message.
 *
 * @returns Object containing:
 *   - message: Human-readable error description
 *   - code: HTTP status code if available
 *   - isProxyHint: Whether this error suggests proxy misconfiguration
 *   - isTransient: Whether this is likely a transient error that will auto-reconnect
 */
export function extractSSEErrorMessage(error: unknown): SSEErrorDetails {
  if (!error || typeof error !== 'object') {
    return {
      message: 'Unknown SSE transport error',
      isProxyHint: true,
      isTransient: true,
    };
  }

  const errorObj = error as { message?: string; code?: number; event?: unknown };
  const rawMessage = errorObj.message ?? '';
  const code = getHttpStatus(error) ?? errorObj.code;

  /**
   * Handle the common "SSE error: undefined" case.
   * This typically occurs when:
   * 1. A reverse proxy buffers the SSE stream (proxy issue)
   * 2. The server closes an idle connection (normal SSE behavior)
   * 3. Network interruption without specific error details
   *
   * In all cases, the eventsource library will attempt to reconnect automatically.
   */
  if (rawMessage === 'SSE error: undefined' || rawMessage === 'undefined' || !rawMessage) {
    return {
      message:
        'SSE connection closed. This can occur due to: (1) idle connection timeout (normal), ' +
        '(2) reverse proxy buffering (check proxy_buffering config), or (3) network interruption.',
      code,
      isProxyHint: true,
      isTransient: true,
    };
  }

  /**
   * Check for timeout patterns. Use case-insensitive matching for common timeout error codes:
   * - ETIMEDOUT: TCP connection timeout
   * - ESOCKETTIMEDOUT: Socket timeout
   * - "timed out" / "timeout": Generic timeout messages
   */
  const lowerMessage = rawMessage.toLowerCase();
  if (
    rawMessage.includes('ETIMEDOUT') ||
    rawMessage.includes('ESOCKETTIMEDOUT') ||
    lowerMessage.includes('timed out') ||
    lowerMessage.includes('timeout after') ||
    lowerMessage.includes('request timeout')
  ) {
    return {
      message: `SSE connection timed out: ${rawMessage}. If behind a reverse proxy, increase proxy_read_timeout.`,
      code,
      isProxyHint: true,
      isTransient: true,
    };
  }

  // Connection reset is often transient (server restart, proxy reload)
  if (rawMessage.includes('ECONNRESET')) {
    return {
      message: `SSE connection reset: ${rawMessage}. The server or proxy may have restarted.`,
      code,
      isProxyHint: false,
      isTransient: true,
    };
  }

  // Connection refused is more serious - server may be down
  if (rawMessage.includes('ECONNREFUSED')) {
    return {
      message: `SSE connection refused: ${rawMessage}. Verify the MCP server is running and accessible.`,
      code,
      isProxyHint: false,
      isTransient: false,
    };
  }

  // DNS failure is usually a configuration issue, not transient
  if (rawMessage.includes('ENOTFOUND') || rawMessage.includes('getaddrinfo')) {
    return {
      message: `SSE DNS resolution failed: ${rawMessage}. Check the server URL is correct.`,
      code,
      isProxyHint: false,
      isTransient: false,
    };
  }

  /**
   * `SdkHttpError` and `SseError` carry the status, and their messages do not always repeat it —
   * "Failed to open SSE stream: Conflict" arrives here with no digits to scan, so reading the
   * message alone classified a 409 as an unrecognized fatal error. Prefer the structured status;
   * keep scanning the message for transports that only stringify it.
   */
  const statusMatch = rawMessage.match(/\b(4\d{2}|5\d{2})\b/);
  const scannedStatus = statusMatch ? parseInt(statusMatch[1], 10) : undefined;
  const carriesHttpStatus = code != null && code >= 400 && code < 600;
  const httpStatus = carriesHttpStatus ? code : scannedStatus;

  if (httpStatus != null) {
    /**
     * 5xx is transient by nature. 409 is transient by recovery: it reports a stale server-side
     * session that the rebuild clears on its own, with nothing for an operator to do. Every
     * other 4xx stays non-transient.
     */
    const isServerError = httpStatus >= 500 && httpStatus < 600;
    return {
      message: rawMessage,
      code: httpStatus,
      isProxyHint: httpStatus === 502 || httpStatus === 503 || httpStatus === 504,
      isTransient: isServerError || httpStatus === 409,
    };
  }

  /**
   * "fetch failed" is a generic undici TypeError that occurs when an in-flight HTTP request
   * is aborted (e.g. after an MCP protocol-level timeout fires). The transport itself is still
   * functional — only the individual request was lost — so treat this as transient.
   */
  if (rawMessage === 'fetch failed') {
    return {
      message:
        'fetch failed (request aborted, likely after a timeout — connection may still be usable)',
      code,
      isProxyHint: false,
      isTransient: true,
    };
  }

  return {
    message: rawMessage,
    code,
    isProxyHint: false,
    isTransient: false,
  };
}

/**
 * Custom error for MCP domain restriction violations.
 * Thrown when a user attempts to connect to an MCP server whose domain is not in the allowlist.
 */
export class MCPDomainNotAllowedError extends Error {
  public readonly code: 'MCP_DOMAIN_NOT_ALLOWED' = MCPErrorCodes.DOMAIN_NOT_ALLOWED;
  public readonly statusCode = 403;
  public readonly domain: string;

  constructor(domain: string, rule?: string) {
    super(`Domain "${domain}" is not allowed${rule ? `. ${rule}` : ''}`);
    this.name = 'MCPDomainNotAllowedError';
    this.domain = domain;
    Object.setPrototypeOf(this, MCPDomainNotAllowedError.prototype);
  }
}

/**
 * Custom error for MCP server inspection failures.
 * Thrown when attempting to connect/inspect an MCP server fails.
 */
export class MCPInspectionFailedError extends Error {
  public readonly code: 'MCP_INSPECTION_FAILED' = MCPErrorCodes.INSPECTION_FAILED;
  public readonly statusCode = 400;
  public readonly serverName: string;

  constructor(serverName: string, cause?: Error) {
    super(`Failed to connect to MCP server "${serverName}"`);
    this.name = 'MCPInspectionFailedError';
    this.serverName = serverName;
    if (cause) {
      this.cause = cause;
    }
    Object.setPrototypeOf(this, MCPInspectionFailedError.prototype);
  }
}

/** Raised when an update would move a retained OAuth client secret across trust boundaries. */
export class MCPOAuthSecretReentryRequiredError extends Error {
  public readonly code: 'MCP_OAUTH_SECRET_REENTRY_REQUIRED' =
    MCPErrorCodes.OAUTH_SECRET_REENTRY_REQUIRED;

  public readonly statusCode = 400;
  public readonly changedFields: readonly string[];

  constructor(changedFields: readonly string[]) {
    super(
      `Re-enter oauth.client_secret when changing OAuth credential binding fields: ${changedFields.join(', ')}`,
    );
    this.name = 'MCPOAuthSecretReentryRequiredError';
    this.changedFields = changedFields;
    Object.setPrototypeOf(this, MCPOAuthSecretReentryRequiredError.prototype);
  }
}

/** Raised when an update would move a retained admin API key across request boundaries. */
export class MCPApiKeyReentryRequiredError extends Error {
  public readonly code: 'MCP_API_KEY_REENTRY_REQUIRED' = MCPErrorCodes.API_KEY_REENTRY_REQUIRED;

  public readonly statusCode = 400;
  public readonly changedFields: readonly string[];

  constructor(changedFields: readonly string[]) {
    super(
      `Re-enter apiKey.key when changing API key credential binding fields: ${changedFields.join(', ')}`,
    );
    this.name = 'MCPApiKeyReentryRequiredError';
    this.changedFields = changedFields;
    Object.setPrototypeOf(this, MCPApiKeyReentryRequiredError.prototype);
  }
}

/**
 * A tool invocation was rejected before LibreChat could know whether the MCP
 * server executed it. Recovery may prepare a later deliberate retry, but this
 * outcome never authorizes an automatic replay of the original call.
 */
export class MCPAuthenticationRejectedError extends Error {
  public readonly code: 'MCP_AUTHENTICATION_REJECTED' = MCPErrorCodes.AUTHENTICATION_REJECTED;
  public readonly statusCode = 403;
  public readonly retryable: boolean;

  constructor(
    public readonly serverName: string,
    public readonly connectionRefreshed: boolean,
    cause?: unknown,
  ) {
    super(
      connectionRefreshed
        ? `MCP server "${serverName}" rejected the bearer credential. The connection was refreshed; retry the tool deliberately.`
        : `MCP server "${serverName}" rejected the bearer credential. Please sign in again.`,
    );
    this.name = 'MCPAuthenticationRejectedError';
    this.retryable = connectionRefreshed;
    this.cause = cause;
    Object.setPrototypeOf(this, MCPAuthenticationRejectedError.prototype);
  }
}

/** A temporary upstream-session refresh failure, distinct from expired login state. */
export class MCPAuthenticationRefreshError extends Error {
  public readonly code: 'MCP_AUTHENTICATION_REFRESH_FAILED' =
    MCPErrorCodes.AUTHENTICATION_REFRESH_FAILED;

  public readonly statusCode = 503;
  public readonly retryable = true;

  constructor(cause?: unknown) {
    super('The OpenID session could not refresh the MCP bearer credential temporarily.');
    this.name = 'MCPAuthenticationRefreshError';
    this.cause = cause;
    Object.setPrototypeOf(this, MCPAuthenticationRefreshError.prototype);
  }
}

/**
 * Type guard to check if an error is an MCPDomainNotAllowedError
 */
export function isMCPDomainNotAllowedError(error: unknown): error is MCPDomainNotAllowedError {
  return error instanceof MCPDomainNotAllowedError;
}

/**
 * Type guard to check if an error is an MCPInspectionFailedError
 */
export function isMCPInspectionFailedError(error: unknown): error is MCPInspectionFailedError {
  return error instanceof MCPInspectionFailedError;
}

/** Type guard for OAuth client-secret binding violations. */
export function isMCPOAuthSecretReentryRequiredError(
  error: unknown,
): error is MCPOAuthSecretReentryRequiredError {
  return error instanceof MCPOAuthSecretReentryRequiredError;
}

/** Type guard for admin API-key binding violations. */
export function isMCPApiKeyReentryRequiredError(
  error: unknown,
): error is MCPApiKeyReentryRequiredError {
  return error instanceof MCPApiKeyReentryRequiredError;
}

export type MCPErrorResponse = {
  statusCode: number;
  body: {
    error: MCPErrorCode;
    message: string;
  };
};

/** Maps MCP errors to their public HTTP response without exposing attached causes or secrets. */
export function getMCPErrorResponse(error: unknown): MCPErrorResponse | null {
  if (
    isMCPDomainNotAllowedError(error) ||
    isMCPInspectionFailedError(error) ||
    isMCPOAuthSecretReentryRequiredError(error) ||
    isMCPApiKeyReentryRequiredError(error)
  ) {
    return {
      statusCode: error.statusCode,
      body: { error: error.code, message: error.message },
    };
  }

  const message =
    typeof error === 'object' &&
    error !== null &&
    'message' in error &&
    typeof error.message === 'string'
      ? error.message
      : undefined;
  if (!message) {
    return null;
  }

  if (message.startsWith(MCPErrorCodes.DOMAIN_NOT_ALLOWED)) {
    return {
      statusCode: 403,
      body: {
        error: MCPErrorCodes.DOMAIN_NOT_ALLOWED,
        message: message.replace(/^MCP_DOMAIN_NOT_ALLOWED\s*:\s*/i, ''),
      },
    };
  }

  if (message.startsWith(MCPErrorCodes.INSPECTION_FAILED)) {
    return {
      statusCode: 400,
      body: { error: MCPErrorCodes.INSPECTION_FAILED, message },
    };
  }

  if (message.startsWith(MCPErrorCodes.OAUTH_SECRET_REENTRY_REQUIRED)) {
    return {
      statusCode: 400,
      body: { error: MCPErrorCodes.OAUTH_SECRET_REENTRY_REQUIRED, message },
    };
  }

  return null;
}

export class ScheduledMCPBearerError extends Error {
  readonly failure: RunGrantFailure;
  readonly outcomes: Array<
    RunGrantFailure & { server: string; detail: 'unattended_auth_required'; agentId?: string }
  >;

  readonly code: RunGrantFailure['status'];
  readonly retryable: boolean;

  constructor(reason: RunGrantFailure['reason'], server: string, agentId?: string) {
    const failure = failureFixtures[reason];
    super('Scheduled MCP resource credential unavailable.');
    this.name = 'ScheduledMCPBearerError';
    this.failure = failure;
    this.outcomes = [
      { server, ...failure, detail: 'unattended_auth_required', ...(agentId && { agentId }) },
    ];
    this.code = failure.status;
    this.retryable = failure.status === 'mcp_unavailable';
  }
}

/** A resource 403 needs permission recovery, not renewed consent. Never infer status from tool text. */
export function createScheduledMCPTransportError(
  error: unknown,
  serverName: string,
  agentId?: string,
): ScheduledMCPBearerError {
  // This wrapper's statusCode is normalized; only its cause carries the resource HTTP status.
  const cause = error instanceof MCPAuthenticationRejectedError ? error.cause : error;
  if (cause instanceof ScheduledMCPBearerError) return cause;
  let forbidden = false;
  if (isMCPTransportAuthenticationError(cause)) {
    const transport = cause as OAuthErrorLike;
    const status = transport.status ?? transport.statusCode ?? getHttpStatus(cause);
    forbidden = status === 403;
  }
  return new ScheduledMCPBearerError(
    forbidden ? 'resource_permission_denied' : 'credential_rejected',
    serverName,
    agentId,
  );
}

/**
 * Thrown when a registry write committed but a step after it failed (permission
 * bookkeeping, cache invalidation). The write stands; `committed` carries what was
 * persisted (undefined for a removal) so a caller can still record it before surfacing
 * the failure. The persisted config can hold decrypted secrets, so the property is
 * non-enumerable and never reaches a serialized or logged error.
 */
export class MCPCommittedWriteError<T = unknown> extends Error {
  public readonly committed!: T | undefined;

  constructor(committed: T | undefined, cause: unknown) {
    /** Fixed text: this message reaches API responses, and the cause may carry driver or cache details. */
    super('MCP server change was saved but a step after it failed');
    this.name = 'MCPCommittedWriteError';
    Object.defineProperty(this, 'committed', { value: committed, enumerable: false });
    /** Non-enumerable, so structured loggers never serialize driver or cache details. */
    Object.defineProperty(this, 'cause', { value: cause, enumerable: false, configurable: true });
    Object.setPrototypeOf(this, MCPCommittedWriteError.prototype);
  }
}

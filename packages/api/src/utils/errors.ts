import { shortenErrorText } from '@librechat/data-schemas';
import { getOutboundTimeout } from './timeouts';

export interface SafeErrorMetadata {
  readonly type: string;
  readonly status?: number;
}

function readProperty(value: object, property: string): unknown {
  try {
    return (value as Record<string, unknown>)[property];
  } catch {
    return undefined;
  }
}

const PRE_CONNECT_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
]);

/** Only failures before dispatch qualify. A reset can follow a successful connection. */
export function isDefiniteConnectFailure(error: unknown): boolean {
  if (error == null || typeof error !== 'object') return false;
  const cause = readProperty(error, 'cause');
  const nested = cause != null && typeof cause === 'object' ? cause : undefined;
  const source = nested && typeof readProperty(nested, 'code') === 'string' ? nested : error;
  const syscall = (nested && readProperty(nested, 'syscall')) ?? readProperty(error, 'syscall');
  if (syscall === 'read' || syscall === 'write') return false;
  const code = readProperty(source, 'code');
  // Node fetch rejects a restricted port before opening a socket and supplies no code.
  if (code == null) return !!nested && readProperty(nested, 'message') === 'bad port';
  return (
    typeof code === 'string' &&
    (PRE_CONNECT_ERROR_CODES.has(code) ||
      code.startsWith('ERR_TLS') ||
      code.includes('CERT') ||
      (code === 'ETIMEDOUT' && syscall === 'connect'))
  );
}

/**
 * Returns bounded diagnostic metadata without error messages, stacks, headers,
 * request bodies, or provider response data that may echo submitted content.
 */
export function getSafeErrorMetadata(error: unknown): SafeErrorMetadata {
  if (error == null || typeof error !== 'object') {
    return { type: 'UnknownError' };
  }

  const directStatus = readProperty(error, 'status') ?? readProperty(error, 'statusCode');
  const response = readProperty(error, 'response');
  const responseStatus =
    response != null && typeof response === 'object' ? readProperty(response, 'status') : undefined;
  const statusCandidate = directStatus ?? responseStatus;
  const status =
    typeof statusCandidate === 'number' &&
    Number.isInteger(statusCandidate) &&
    statusCandidate >= 100 &&
    statusCandidate <= 599
      ? statusCandidate
      : undefined;

  return {
    type: error instanceof Error ? 'Error' : 'UnknownError',
    ...(status !== undefined && { status }),
  };
}

/** The HTTP status a provider answered with. The AWS SDK keeps its own in `$metadata`. */
export function getProviderStatus(error: unknown): number | undefined {
  const { status } = getSafeErrorMetadata(error);
  if (status != null || error == null || typeof error !== 'object') return status;
  const metadata = readProperty(error, '$metadata');
  if (metadata == null || typeof metadata !== 'object') return undefined;
  const aws = readProperty(metadata, 'httpStatusCode');
  return typeof aws === 'number' && Number.isInteger(aws) ? aws : undefined;
}

const MAX_SAFE_ERROR_TEXT = 2000;

function redactUrl(match: string, scheme?: string): string {
  if (scheme == null) {
    return '[url]';
  }
  if (scheme.toLowerCase() === 'file') {
    return match;
  }

  try {
    const url = new URL(match);
    return `${url.protocol}//${url.host}/[redacted]`;
  } catch {
    return '[url]';
  }
}

function redactSecrets(value: string): string {
  /** Shortened before it is cut, so the short form is the same at any length. */
  return shortenErrorText(value)
    .slice(0, MAX_SAFE_ERROR_TEXT)
    .replace(/\b(?<![a-z0-9+.-])([a-z][a-z0-9+.-]{0,31}):\/\/\S+|:\/\/\S+/gi, redactUrl)
    .replace(/\b(bearer|basic)\s+\S+/gi, '$1 [redacted]')
    .slice(0, MAX_SAFE_ERROR_TEXT);
}

/**
 * The request-boundary counterpart to {@link getSafeErrorMetadata}: the error's own
 * description and stack, with recognized URLs reduced to their origins, unrecognized
 * URL tails removed, and bearer credentials removed. A signed storage URL carries its
 * object path and signature in the parts that are dropped, while the origin is what
 * an operator needs to place the failure.
 *
 * Returned as text because the caller must log it inside the message and pass no
 * winston metadata: metadata arms `format.splat()` and promotes an SDK error's own
 * enumerable properties — `request.url`, `config`, `response.headers` — onto the
 * record, which is the wider leak an error object causes at a log site.
 *
 * Use this where a handler catches every failure on a route and the class of error is
 * not known ahead of time. Prefer `getSafeErrorMetadata` where the error may echo
 * submitted content, such as a provider response body.
 */
export function getSafeErrorText(error: unknown): string {
  if (typeof error === 'string') {
    return redactSecrets(error);
  }

  if (error == null || typeof error !== 'object') {
    return 'UnknownError';
  }

  const stack = readProperty(error, 'stack');
  if (typeof stack === 'string' && stack.length > 0) {
    return redactSecrets(stack);
  }

  const name = readProperty(error, 'name');
  const message = readProperty(error, 'message');
  const described = [
    typeof name === 'string' && name.length > 0
      ? name.slice(0, MAX_SAFE_ERROR_TEXT)
      : 'UnknownError',
    typeof message === 'string' && message.length > 0
      ? message.slice(0, MAX_SAFE_ERROR_TEXT)
      : undefined,
  ]
    .filter(Boolean)
    .join(': ');

  return redactSecrets(described);
}

/**
 * Whether a caught error is a cancellation rather than a genuine failure.
 *
 * An aborted signal on its own proves only that the run is over: a permission,
 * OAuth, or upstream error can reject in the same tick a user presses Stop, and
 * treating those as cancellations hides real faults from operational alerts.
 * Callers that want to quiet a cancellation should require this as well as the
 * signal state. Walks `cause` because intermediate layers rewrap the rejection.
 */
export function isAbortError(error: unknown): boolean {
  const visited = new Set<unknown>();
  let current: unknown = error;

  while (current != null && typeof current === 'object' && !visited.has(current)) {
    visited.add(current);

    /** A request cancelled by its own `timeouts` deadline failed; nobody stopped it. */
    if (getOutboundTimeout(current)) {
      return false;
    }

    const name = readProperty(current, 'name');
    const code = readProperty(current, 'code');
    const messageValue = readProperty(current, 'message');
    const message = typeof messageValue === 'string' ? messageValue : '';

    if (
      name === 'AbortError' ||
      code === 'ABORT_ERR' ||
      code === 'ERR_CANCELED' ||
      message.includes('AbortError') ||
      /(?:operation|request|stream) was aborted/i.test(message)
    ) {
      return true;
    }

    current = readProperty(current, 'cause');
  }

  return false;
}

/** Whether an error represents cancellation by this specific owning signal. */
export function isOwnedAbortError(error: unknown, signal?: AbortSignal | null): boolean {
  return signal?.aborted === true && (isAbortError(error) || error === signal.reason);
}

import { logger } from '@librechat/data-schemas';
import type { Response } from 'express';
import { getSafeErrorMetadata, getSafeErrorText } from './errors';

export interface KnownHttpError {
  readonly match: new (...args: never[]) => Error;
  readonly status?: number;
}

export interface SafeErrorResponseOptions {
  /** HTTP status when no known error overrides it. Defaults to 500. */
  readonly status?: number;
  /** Response JSON field carrying the sentence. Defaults to `'message'`. */
  readonly field?: 'error' | 'message';
  /** Server log prefix; logs redacted error text without extra metadata. */
  readonly log: string;
  /** Error classes whose own message (and optional status) are written for callers. */
  readonly known?: ReadonlyArray<KnownHttpError>;
}

type ErrorResponseTarget = Pick<Response, 'status'> & {
  headersSent?: boolean;
  destroyed?: boolean;
};

/**
 * Logs a caught error safely on the server and answers with a fixed plain sentence unless the
 * error matches an explicitly approved caller-facing error class.
 */
export function sendSafeError(
  res: ErrorResponseTarget,
  error: unknown,
  fallback: string,
  options: SafeErrorResponseOptions,
): Response | undefined {
  logger.error(`${options.log}: ${getSafeErrorText(error)}`);
  if (res.destroyed || res.headersSent) {
    return undefined;
  }

  const field = options.field ?? 'message';
  const defaultStatus = options.status ?? 500;
  const matched = options.known?.find((entry) => error instanceof entry.match);

  if (matched && error instanceof Error) {
    const status = matched.status ?? getSafeErrorMetadata(error).status ?? defaultStatus;
    const text = error.message.trim() || fallback;
    return res.status(status).json({ [field]: text });
  }

  return res.status(defaultStatus).json({ [field]: fallback });
}

/**
 * Normalizes an error-like object into an HTTP status and message.
 * Keeps messages from plain `{ status, message }` descriptors, while replacing raw `Error`
 * messages with `fallbackMessage` so internal diagnostics never reach callers.
 */
export function normalizeHttpError(
  err: Error | { status?: number; message?: string } | unknown,
  fallbackStatus = 400,
  fallbackMessage = 'An error occurred.',
): {
  status: number;
  message: string;
} {
  const status = getSafeErrorMetadata(err).status ?? fallbackStatus;

  if (
    err != null &&
    typeof err === 'object' &&
    !(err instanceof Error) &&
    'message' in err &&
    typeof err.message === 'string' &&
    err.message.length > 0
  ) {
    return { status, message: err.message };
  }

  return { status, message: fallbackMessage };
}

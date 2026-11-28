/** Stable codes of a Persian TTS failure. Messages never carry provider payloads or the text spoken. */
export type TtsErrorCode =
  | 'unsupported_selection'
  | 'invalid_request'
  | 'unauthorized'
  | 'insufficient_credit'
  | 'forbidden'
  | 'rate_limited'
  | 'provider_unavailable'
  | 'bad_content_type'
  | 'empty_audio'
  | 'conversion_unavailable'
  | 'conversion_failed'
  | 'unknown_outcome';

export class TtsError extends Error {
  readonly code: TtsErrorCode;
  readonly status?: number;
  /** Name of the invalid request parameter on a 400 (`voice`, `response_format`), when the provider named one */
  readonly param?: string;
  /** OpenRouter `X-Generation-Id` of the failed call, for support follow-up */
  readonly generationId?: string;

  constructor(
    code: TtsErrorCode,
    message: string,
    options: { status?: number; param?: string; generationId?: string; cause?: unknown } = {},
  ) {
    super(message, options.cause ? { cause: options.cause } : undefined);
    this.name = 'TtsError';
    this.code = code;
    this.status = options.status;
    this.param = options.param;
    this.generationId = options.generationId;
  }
}

export function isTtsError(error: unknown): error is TtsError {
  return error instanceof TtsError;
}

/** A parameter name is shown only when it looks like one (never free provider text). */
const PARAM = /^[A-Za-z0-9_.[\]]{1,60}$/;

/** The invalid parameter a 400 body names (`error.param` or `error.metadata.param`), else undefined. */
export function badParam(body: unknown): string | undefined {
  const error = (body as { error?: { param?: unknown; metadata?: { param?: unknown } } } | null)
    ?.error;
  const candidate = error?.param ?? error?.metadata?.param;
  return typeof candidate === 'string' && PARAM.test(candidate) ? candidate : undefined;
}

/**
 * Maps a failed HTTP status to a TtsError. 401, 402 and 403 are never retried; 429 and 502 may be
 * retried by the caller ({@link isRetryable}).
 */
export function errorForStatus(
  status: number,
  options: { param?: string; generationId?: string } = {},
): TtsError {
  const extra = { status, ...options };
  switch (status) {
    case 400:
      return new TtsError(
        'invalid_request',
        options.param
          ? `The speech provider rejected the request parameter "${options.param}".`
          : 'The speech provider rejected the request.',
        extra,
      );
    case 401:
      return new TtsError('unauthorized', 'The speech provider key was rejected.', extra);
    case 402:
      return new TtsError('insufficient_credit', 'The speech provider account is out of credit.', extra);
    case 403:
      return new TtsError('forbidden', 'The speech provider refused this model or input.', extra);
    case 429:
      return new TtsError('rate_limited', 'The speech provider is rate limiting requests.', extra);
    case 502:
      return new TtsError('provider_unavailable', 'The speech provider is temporarily unavailable.', extra);
    default:
      return new TtsError('provider_unavailable', `The speech provider answered ${status}.`, extra);
  }
}

/**
 * Only 429 (not processed) and 502 (upstream failed before audio) are retried. A timeout or a
 * dropped connection leaves the outcome unknown, so it is never repeated blindly.
 */
export const isRetryable = (error: TtsError): boolean =>
  error.code === 'rate_limited' || error.code === 'provider_unavailable';

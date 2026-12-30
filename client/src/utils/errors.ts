import axios from 'axios';
import { isCodeWorkspaceSelectionErrorReason } from 'librechat-data-provider';
import { codeWorkspaceErrorKeys as workspaceErrorKeys } from '@librechat/chat';
import type { CodeWorkspaceSelectionErrorReason } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';

/**
 * Returns the HTTP response status code from an error, regardless of the
 * HTTP client used.  Handles Axios errors first, then falls back to checking
 * for a plain `status` property so callers never need to import axios.
 */
export const getResponseStatus = (error: unknown): number | undefined => {
  if (axios.isAxiosError(error)) {
    return error.response?.status;
  }
  if (error != null && typeof error === 'object' && 'status' in error) {
    const { status } = error as { status: unknown };
    if (typeof status === 'number') {
      return status;
    }
  }
  return undefined;
};

export const isNotFoundError = (error: unknown): boolean => getResponseStatus(error) === 404;

/** The server answered that there is nothing here for this person to open, not that it failed. */
export const isUnavailableError = (error: unknown): boolean => {
  const status = getResponseStatus(error);
  return status === 400 || status === 403 || status === 404;
};

/** A failure that asking again can fix: no answer at all, a timeout or a server error. */
export const isTransientError = (error: unknown): boolean => {
  const status = getResponseStatus(error);
  return status == null || status === 408 || status >= 500;
};

/** The package's sentence keys for a refused workspace selection, typed as this app's keys. */
export const codeWorkspaceErrorKeys = workspaceErrorKeys as Record<
  CodeWorkspaceSelectionErrorReason,
  TranslationKeys
>;

/** Reads the workspace rejection reason a failed request carried, when the server sent one. */
export const getCodeWorkspaceErrorReason = (
  error: unknown,
): CodeWorkspaceSelectionErrorReason | undefined => {
  if (!axios.isAxiosError(error)) {
    return undefined;
  }
  const data: unknown = error.response?.data;
  const reason = data != null && typeof data === 'object' && 'reason' in data ? data.reason : null;
  return isCodeWorkspaceSelectionErrorReason(reason) ? reason : undefined;
};

export const getResponseErrorCode = <TCode extends string>(error: unknown): TCode | undefined => {
  if (!axios.isAxiosError<{ code?: string }>(error)) {
    return undefined;
  }
  const code = error.response?.data?.code;
  return typeof code === 'string' ? (code as TCode) : undefined;
};

type ApiErrorData = {
  code?: unknown;
  error?: unknown;
  message?: unknown;
  agent_ids?: unknown;
  retryAfterSeconds?: unknown;
};

const BODY_PARSER_ERROR_KEYS: Record<string, TranslationKeys> = {
  request_too_large: 'com_error_request_too_large',
  too_many_parameters: 'com_error_request_too_large',
  unsupported_charset: 'com_error_request_unsupported',
  unsupported_encoding: 'com_error_request_unsupported',
  request_aborted: 'com_error_request_invalid',
  request_size_invalid: 'com_error_request_invalid',
  request_depth_exceeded: 'com_error_request_invalid',
  invalid_request_body: 'com_error_request_invalid',
  request_verification_failed: 'com_error_request_invalid',
};

const getErrorResponseStatus = (error: unknown): number | undefined => {
  const direct = getResponseStatus(error);
  if (direct !== undefined) {
    return direct;
  }
  if (error != null && typeof error === 'object' && 'response' in error) {
    const status = (error as { response?: { status?: unknown } }).response?.status;
    if (typeof status === 'number') {
      return status;
    }
  }
  return undefined;
};

/** Maps a server body-parser refusal code (or bare HTTP 413) to a localized translation key. */
export const getBodyParserErrorKey = (error: unknown): TranslationKeys | undefined => {
  const code = getNonEmptyString(getApiErrorData(error)?.code);
  if (code != null && Object.prototype.hasOwnProperty.call(BODY_PARSER_ERROR_KEYS, code)) {
    return BODY_PARSER_ERROR_KEYS[code];
  }
  if (getErrorResponseStatus(error) === 413) {
    return 'com_error_request_too_large';
  }
  return undefined;
};

/**
 * Returns the remaining retry delay in whole seconds when a failed response carries
 * `response.data.retryAfterSeconds` or a numeric `Retry-After` header.
 */
export const getRetryAfterSeconds = (error: unknown): number | undefined => {
  const fromBody = getApiErrorData(error)?.retryAfterSeconds;
  if (typeof fromBody === 'number' && Number.isFinite(fromBody) && fromBody > 0) {
    return Math.ceil(fromBody);
  }
  if (error != null && typeof error === 'object' && 'response' in error) {
    const headers = (error as { response?: { headers?: Record<string, unknown> } }).response
      ?.headers;
    const rawHeader = headers?.['retry-after'] ?? headers?.['Retry-After'];
    if (typeof rawHeader === 'string' && /^\d+$/.test(rawHeader.trim())) {
      const parsed = Number(rawHeader.trim());
      if (Number.isFinite(parsed) && parsed > 0) {
        return parsed;
      }
    }
  }
  return undefined;
};

const getNonEmptyString = (value: unknown): string | undefined => {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
};

/**
 * Safely extracts the `response.data` payload from an error, regardless of
 * the HTTP client used, so callers never need to import axios.
 */
const getApiErrorData = (error: unknown): ApiErrorData | undefined => {
  if (error == null || typeof error !== 'object' || !('response' in error)) {
    return undefined;
  }
  const { response } = error as { response: unknown };
  if (response == null || typeof response !== 'object' || !('data' in response)) {
    return undefined;
  }
  const { data } = response as { data: unknown };
  if (data == null || typeof data !== 'object' || Array.isArray(data)) {
    return undefined;
  }
  return data as ApiErrorData;
};

/**
 * Returns the server's error message from a failed API response, preferring
 * `response.data.message` (which carries the human-readable detail when paired
 * with a status title or machine code in `response.data.error`) over
 * `response.data.error` or `response.data.error.message`; falls back to the
 * provided message when the server sent no usable string.
 */
export const getApiErrorMessage = (error: unknown, fallback: string): string => {
  const data = getApiErrorData(error);
  const message = getNonEmptyString(data?.message);
  if (message != null) {
    return message;
  }
  const directError = getNonEmptyString(data?.error);
  if (directError != null) {
    return directError;
  }
  if (data?.error != null && typeof data.error === 'object' && 'message' in data.error) {
    const nestedMessage = getNonEmptyString((data.error as { message?: unknown }).message);
    if (nestedMessage != null) {
      return nestedMessage;
    }
  }
  return fallback;
};

/**
 * Returns the offending agent ids from a failed API response when the server
 * included them as a non-empty `response.data.agent_ids` string array.
 */
export const getApiErrorAgentIds = (error: unknown): string[] | undefined => {
  const ids = getApiErrorData(error)?.agent_ids;
  if (!Array.isArray(ids) || ids.length === 0) {
    return undefined;
  }
  const cleaned: string[] = [];
  for (const id of ids) {
    const trimmed = getNonEmptyString(id);
    if (trimmed == null) {
      return undefined;
    }
    cleaned.push(trimmed);
  }
  return cleaned;
};

const PICTURES_UNAVAILABLE = 'com_error_files_pictures_unavailable';

/** What to say when the server could not process a picture right now, or nothing. */
export const getPictureErrorKey = (error: unknown): typeof PICTURES_UNAVAILABLE | undefined =>
  getApiErrorMessage(error, '') === PICTURES_UNAVAILABLE ? PICTURES_UNAVAILABLE : undefined;

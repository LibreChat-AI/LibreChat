import { ViolationTypes } from 'librechat-data-provider';
import type { StartGenerationError } from './start';
import { classifyErrorText } from '../errors/classify';
import { readPluginRefusal } from '../errors/plugin';
import { HEADERS_ERROR } from '../transport/headers';
import { isRetryableNetworkError } from './start';

export const parseSSEErrorData = (body: string): unknown | null => {
  const blocks = body.split(/\r?\n\r?\n/);
  for (const block of blocks) {
    const lines = block.split(/\r?\n/);
    const event = lines
      .find((line) => line.startsWith('event:'))
      ?.slice('event:'.length)
      .trim();
    if (event !== 'error') {
      continue;
    }

    const data = lines
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice('data:'.length).trimStart())
      .join('\n')
      .trim();

    if (!data) {
      return null;
    }

    try {
      return JSON.parse(data);
    } catch {
      return data;
    }
  }

  return null;
};

export const getSSEErrorText = (payload: unknown): string | null => {
  if (typeof payload === 'string') {
    return payload;
  }

  if (payload == null || typeof payload !== 'object') {
    return null;
  }

  const record = payload as Record<string, unknown>;
  const text = record.text ?? record.message ?? record.error;
  return typeof text === 'string' && text.length > 0 ? text : null;
};

const isConvoAccess = (payload: unknown): boolean => {
  const text = getSSEErrorText(payload);
  const kind = text != null ? classifyErrorText(text) : null;
  return kind?.kind === 'payload' && kind.code === ViolationTypes.CONVO_ACCESS;
};

const replacedConflictCodes = new Set([
  'RUN_REPLACED',
  'GENERATION_REPLACED',
  'GENERATION_PREDECESSOR_MISMATCH',
]);

/** Whether a start failure proves the turn was refused before beginning with nothing saved. */
export const isStartRefusal = (
  error: StartGenerationError | undefined,
  errorData?: unknown,
  options?: { isNewConversation?: boolean; hadNetworkRetry?: boolean },
): boolean => {
  if (options?.hadNetworkRetry === true) return false;
  const data = errorData !== undefined ? errorData : error?.response?.data;
  if (readPluginRefusal(data) != null) return true;
  const status = error?.response?.status;
  if (status != null) {
    if (status === 408) return false;
    if (status === 409) {
      const code =
        data != null && typeof data === 'object' ? (data as { code?: unknown }).code : undefined;
      return typeof code !== 'string' || !replacedConflictCodes.has(code);
    }
    if ((status >= 400 && status < 500) || status === 502 || status === 503) return true;
    if (status !== 200) return false;
  }
  if (error != null && error.response == null) {
    return (
      error.code === HEADERS_ERROR ||
      isRetryableNetworkError(error) ||
      (error instanceof TypeError && typeof navigator !== 'undefined' && navigator.onLine === false)
    );
  }
  if (typeof data !== 'string') return false;
  const sse = parseSSEErrorData(data);
  if (sse == null) return false;
  const lastResponseAt =
    typeof sse === 'object'
      ? (sse as { conversation?: { lastResponseAt?: unknown } }).conversation?.lastResponseAt
      : undefined;
  if (typeof lastResponseAt === 'string' && lastResponseAt) return false;
  return options?.isNewConversation === true || isConvoAccess(sse);
};

export const getStreamStartFailureText = (errorData?: unknown): string => {
  if (typeof errorData === 'string') {
    const sseErrorData = parseSSEErrorData(errorData);
    if (sseErrorData != null) {
      return getSSEErrorText(sseErrorData) ?? JSON.stringify(sseErrorData);
    }

    return errorData || 'Error connecting to server, try refreshing the page.';
  }

  return errorData
    ? JSON.stringify(errorData)
    : 'Error connecting to server, try refreshing the page.';
};

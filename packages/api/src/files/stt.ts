import { logger } from '@librechat/data-schemas';
import {
  extractEnvVariable,
  STT_LANGUAGE_LOCALE_REGEX,
  STT_OPENAI_RESERVED_EXTRA_PARAMS,
} from 'librechat-data-provider';
import type { Readable } from 'node:stream';
import { resolveConfigSecret } from '~/admin/secrets';
import { getSafeErrorMetadata } from '~/utils';

const DEFAULT_OPENAI_STT_URL = 'https://api.openai.com/v1/audio/transcriptions';

export type STTExtraParamValue = string | number | boolean;

export interface OpenAISTTSchema {
  url?: string;
  apiKey?: string;
  model: string;
  language?: string;
  extraParams?: Record<string, STTExtraParamValue>;
}

export interface OpenAISTTRequestData {
  file: Readable | Buffer;
  model: string;
  language?: string;
  [key: string]: Readable | Buffer | STTExtraParamValue | undefined;
}

export interface OpenAISTTHeaders {
  'Content-Type': 'multipart/form-data';
  Authorization?: string;
}

/**
 * Validates and extracts an ISO-639-1 language code from a locale string (e.g., "en-US" -> "en").
 */
export function getValidatedLanguageCode(language?: unknown): string | null {
  try {
    if (language == null || language === '') {
      return null;
    }

    if (typeof language !== 'string') {
      logger.warn(
        '[STT] Invalid language format. Expected ISO-639-1 locale code like "en-US" or "en". Skipping language parameter.',
      );
      return null;
    }

    const normalized = language.trim().toLowerCase();
    if (!normalized) {
      return null;
    }

    if (STT_LANGUAGE_LOCALE_REGEX.test(normalized)) {
      return normalized.split('-')[0];
    }

    logger.warn(
      '[STT] Invalid language format. Expected ISO-639-1 locale code like "en-US" or "en". Skipping language parameter.',
    );
    return null;
  } catch (error) {
    logger.error('[STT] Error validating language code:', getSafeErrorMetadata(error));
    return null;
  }
}

/**
 * Resolves the effective transcription language: client language when provided,
 * falling back to the server-configured default when absent or blank.
 */
export function resolveSTTLanguage(clientLanguage?: unknown, fallbackLanguage?: unknown): unknown {
  if (typeof clientLanguage === 'string') {
    const trimmed = clientLanguage.trim();
    return trimmed.length > 0 ? trimmed : fallbackLanguage;
  }
  return clientLanguage != null ? clientLanguage : fallbackLanguage;
}

function isValidExtraParamValue(value: unknown): value is STTExtraParamValue {
  return (
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  );
}

/**
 * Filters provider extraParams so reserved request fields, prototype keys, and non-primitive
 * values cannot overwrite core multipart fields or bypass language validation.
 */
export function sanitizeSTTExtraParams(
  extraParams?: Record<string, unknown> | null,
): Record<string, STTExtraParamValue> {
  if (extraParams == null || typeof extraParams !== 'object' || Array.isArray(extraParams)) {
    return {};
  }

  const safe: Record<string, STTExtraParamValue> = {};
  for (const [key, value] of Object.entries(extraParams)) {
    if (!key || STT_OPENAI_RESERVED_EXTRA_PARAMS.has(key)) {
      continue;
    }
    if (!isValidExtraParamValue(value)) {
      continue;
    }
    safe[key] = value;
  }
  return safe;
}

/**
 * Prepares the URL, multipart payload, and headers for an OpenAI-compatible STT request.
 */
export function prepareOpenAISTTRequest(
  schema: OpenAISTTSchema,
  audio: Readable | Buffer,
  language?: unknown,
): [string, OpenAISTTRequestData, OpenAISTTHeaders] {
  // Match OCR/Azure speech fields: expand `${VAR}` and `${VAR}/path` in librechat.yaml.
  const url = extractEnvVariable(schema?.url || '') || DEFAULT_OPENAI_STT_URL;
  const apiKey = schema?.apiKey ? resolveConfigSecret(schema.apiKey) || '' : '';

  const data: OpenAISTTRequestData = {
    file: audio,
    model: schema.model,
  };

  const effectiveLanguage = resolveSTTLanguage(language, schema?.language);
  const validLanguage = getValidatedLanguageCode(effectiveLanguage);
  if (validLanguage) {
    data.language = validLanguage;
  }

  const safeParams = sanitizeSTTExtraParams(schema?.extraParams);
  Object.assign(data, safeParams);

  const headers: OpenAISTTHeaders = {
    'Content-Type': 'multipart/form-data',
    ...(apiKey && { Authorization: `Bearer ${apiKey}` }),
  };

  return [url, data, headers];
}

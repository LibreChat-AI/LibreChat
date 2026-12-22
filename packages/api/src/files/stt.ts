import { logger } from '@librechat/data-schemas';
import {
  extractEnvVariable,
  STT_LANGUAGE_LOCALE_REGEX,
  STT_OPENAI_RESERVED_EXTRA_PARAMS,
} from 'librechat-data-provider';
import type { Readable } from 'node:stream';
import type { Response } from 'express';
import type { OpenAISTTConfig, TranscriptionHints } from './transcription';
import type { RequestUser } from '~/types';
import { OpenIDReauthRequiredError, sendOpenIDReauthResponse } from '~/utils/oidc';
import { getBlockedUninspectableFileField } from '~/protection/files';
import { addConfiguredHeaders, getSafeErrorMetadata } from '~/utils';
import { getTranscriptionHints } from './transcription';
import { resolveConfigSecret } from '~/admin/secrets';

const DEFAULT_OPENAI_STT_URL = 'https://api.openai.com/v1/audio/transcriptions';

export type STTExtraParamValue = string | number | boolean;

export interface OpenAISTTSchema
  extends Pick<OpenAISTTConfig, 'prompt' | 'keywords' | 'languages'> {
  url?: string;
  headers?: Record<string, string>;
  apiKey?: string;
  model: string;
  language?: string;
  extraParams?: Record<string, STTExtraParamValue>;
}

export interface OpenAISTTRequestData extends TranscriptionHints {
  file: Readable | Buffer;
  model: string;
  [key: string]: Readable | Buffer | STTExtraParamValue | string[] | undefined;
}

export interface OpenAISTTHeaders {
  'Content-Type': 'multipart/form-data';
  Authorization?: string;
  [key: string]: string | undefined;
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
 * The server `language` fallback stands in for the user's language when the client sends
 * none, so on `gpt-transcribe` models it is sent as `languages` like a user's choice would be.
 */
export function prepareOpenAISTTRequest(
  schema: OpenAISTTSchema,
  audio: Readable | Buffer,
  language?: unknown,
  user?: Partial<RequestUser>,
): [string, OpenAISTTRequestData, OpenAISTTHeaders] {
  const url = extractEnvVariable(schema?.url || '') || DEFAULT_OPENAI_STT_URL;
  const apiKey = schema?.apiKey ? resolveConfigSecret(schema.apiKey) || '' : '';

  const data: OpenAISTTRequestData = {
    file: audio,
    model: schema.model,
  };

  /* extraParams first: the hint fields are validated per model, so they are applied last
     and a `prompt`, `keywords` or `languages` in extraParams cannot replace them. */
  Object.assign(
    data,
    sanitizeSTTExtraParams(schema?.extraParams),
    getTranscriptionHints(schema, schema?.model, resolveSTTLanguage(language, schema?.language)),
  );

  const baseHeaders: Record<string, string> = {
    'Content-Type': 'multipart/form-data',
    ...(apiKey && { Authorization: `Bearer ${apiKey}` }),
  };
  const headers = addConfiguredHeaders(baseHeaders, schema?.headers, user) as OpenAISTTHeaders;

  return [url, data, headers];
}

/**
 * Returns the blocked uninspectable field for an STT failure, or `null` when the error
 * is an OpenID reauthentication failure that must surface as 401 rather than a 400 filter block.
 */
export function getBlockedUninspectableSTTErrorField(
  error: unknown,
  filters?: Parameters<typeof getBlockedUninspectableFileField>[0],
): string | null {
  if (error instanceof OpenIDReauthRequiredError) {
    return null;
  }
  return getBlockedUninspectableFileField(filters, ['transcript']);
}

/** Sends a 401 reauth response for OpenID token errors or logs and replies 500 for STT failures. */
export function handleSTTServiceError(error: unknown, res: Response): void {
  if (sendOpenIDReauthResponse(error, res)) {
    return;
  }
  logger.error('[STT] An error occurred while processing the audio:', getSafeErrorMetadata(error));
  res.sendStatus(500);
}

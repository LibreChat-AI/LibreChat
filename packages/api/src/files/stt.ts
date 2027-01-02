import FormData from 'form-data';
import { Readable } from 'node:stream';
import { logger } from '@librechat/data-schemas';
import {
  STTErrorCode,
  extractEnvVariable,
  resolveOpenAISTTModel,
  STT_LANGUAGE_LOCALE_REGEX,
  STT_OPENAI_RESERVED_EXTRA_PARAMS,
} from 'librechat-data-provider';
import type { Response } from 'express';
import type { SafeErrorMetadata } from '~/utils';
import type { RequestUser } from '~/types';
import { OpenIDReauthRequiredError, sendOpenIDReauthResponse } from '~/utils/oidc';
import { getBlockedUninspectableFileField } from '~/protection/files';
import { addConfiguredHeaders, getSafeErrorMetadata } from '~/utils';
import { EmptyExtractedTextError } from './upload/errors';
import { getOutboundTimeout } from '~/utils/timeouts';
import { resolveConfigSecret } from '~/admin/secrets';
import { hasUsableExtractedText } from './extract';
import { genAzureEndpoint } from '~/utils/azure';
import { normalizeSpeechApiKey } from './speech';

const DEFAULT_OPENAI_STT_URL = 'https://api.openai.com/v1/audio/transcriptions';
const AZURE_STT_MAX_BYTES = 25 * 1024 * 1024;
const AZURE_STT_ACCEPTED_FORMATS = [
  'flac',
  'mp3',
  'mp4',
  'mpeg',
  'mpga',
  'm4a',
  'ogg',
  'wav',
  'webm',
];

/** Maps audio MIME types to their corresponding file extensions. */
export const MIME_TO_EXTENSION_MAP: Record<string, string> = {
  // MP4 container formats
  'audio/mp4': 'm4a',
  'audio/x-m4a': 'm4a',
  // Ogg formats
  'audio/ogg': 'ogg',
  'audio/vorbis': 'ogg',
  'application/ogg': 'ogg',
  // Wave formats
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/wave': 'wav',
  // MP3 formats
  'audio/mp3': 'mp3',
  'audio/mpeg': 'mp3',
  'audio/mpeg3': 'mp3',
  // WebM formats
  'audio/webm': 'webm',
  // Additional formats
  'audio/flac': 'flac',
  'audio/x-flac': 'flac',
};

/** Gets the file extension for an audio MIME type, defaulting to `webm`. */
export function getFileExtensionFromMime(mimeType?: string | null): string {
  if (!mimeType) {
    return 'webm';
  }

  const extension = MIME_TO_EXTENSION_MAP[mimeType];
  if (extension) {
    return extension;
  }

  const subtype = mimeType.split('/')[1]?.toLowerCase();
  if (subtype && ['mp3', 'mp4', 'ogg', 'wav', 'webm', 'm4a', 'flac'].includes(subtype)) {
    return subtype === 'mp4' ? 'm4a' : subtype;
  }

  if (subtype?.includes('mp4') || subtype?.includes('m4a')) {
    return 'm4a';
  }
  if (subtype?.includes('ogg')) {
    return 'ogg';
  }
  if (subtype?.includes('wav')) {
    return 'wav';
  }
  if (subtype?.includes('mp3') || subtype?.includes('mpeg')) {
    return 'mp3';
  }
  if (subtype?.includes('webm')) {
    return 'webm';
  }

  return 'webm';
}

export type STTExtraParamValue = string | number | boolean;

export interface OpenAISTTSchema {
  url?: string;
  headers?: Record<string, string>;
  apiKey?: string;
  model?: string | null;
  language?: string;
  extraParams?: Record<string, STTExtraParamValue>;
}

export interface OpenAISTTRequestData {
  file: Readable | Buffer;
  model: string;
  language?: string;
  languages?: string[];
  [key: string]: Readable | Buffer | string[] | STTExtraParamValue | undefined;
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
    if (!key || STT_OPENAI_RESERVED_EXTRA_PARAMS.has(key.trim())) {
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
  user?: Partial<RequestUser>,
  filename?: string,
): [string, OpenAISTTRequestData, OpenAISTTHeaders] {
  const model = resolveOpenAISTTModel(schema);
  if (model == null) {
    throw new Error('Missing transcription model for custom OpenAI endpoint');
  }
  const url = extractEnvVariable(schema?.url || '') || DEFAULT_OPENAI_STT_URL;
  const apiKey = normalizeSpeechApiKey(resolveConfigSecret(schema?.apiKey));

  const data: OpenAISTTRequestData = {
    file: filename ? Object.assign(Readable.from(audio), { path: filename }) : audio,
    model,
  };

  const effectiveLanguage = resolveSTTLanguage(language, schema?.language);
  const validLanguage = getValidatedLanguageCode(effectiveLanguage);
  if (validLanguage) {
    if (/^gpt-transcribe(?:-\d{4}-\d{2}-\d{2})?$/.test(model.trim())) {
      data.languages = [validLanguage];
    } else {
      data.language = validLanguage;
    }
  }

  const safeParams = sanitizeSTTExtraParams(schema?.extraParams);
  Object.assign(data, safeParams);

  const baseHeaders: Record<string, string> = {
    'Content-Type': 'multipart/form-data',
    ...(apiKey && { Authorization: `Bearer ${apiKey}` }),
  };
  const headers = addConfiguredHeaders(baseHeaders, schema?.headers, user) as OpenAISTTHeaders;

  return [url, data, headers];
}

export interface AzureOpenAISTTSchema {
  instanceName?: string;
  deploymentName?: string;
  apiVersion?: string;
  apiKey?: string;
}

export interface STTAudioFile {
  originalname?: string;
  mimetype?: string;
  size?: number;
}

/**
 * Prepares the URL, multipart FormData payload, and headers for an Azure OpenAI STT request.
 */
export function prepareAzureOpenAISTTRequest(
  schema: AzureOpenAISTTSchema | undefined,
  audioBuffer: Buffer,
  audioFile: STTAudioFile,
  language?: unknown,
): [string, FormData, Record<string, string>] {
  const url = `${genAzureEndpoint({
    azureOpenAIApiInstanceName: extractEnvVariable(schema?.instanceName || ''),
    azureOpenAIApiDeploymentName: extractEnvVariable(schema?.deploymentName || ''),
  })}/audio/transcriptions?api-version=${extractEnvVariable(schema?.apiVersion || '')}`;

  const apiKey = normalizeSpeechApiKey(resolveConfigSecret(schema?.apiKey));

  if (audioBuffer.byteLength > AZURE_STT_MAX_BYTES) {
    throw new STTRefusalError(413, 'The audio file size exceeds the limit of 25MB');
  }

  const mimetype = audioFile.mimetype ?? '';
  const [mimePrefix, rawFormat = ''] = mimetype.split('/');
  const isAudioMime = mimePrefix === 'audio' || mimePrefix === 'video';
  const isKnownMime = mimetype in MIME_TO_EXTENSION_MAP;
  const normalizedFormat = isKnownMime ? MIME_TO_EXTENSION_MAP[mimetype] : null;
  if (
    (normalizedFormat == null || !AZURE_STT_ACCEPTED_FORMATS.includes(normalizedFormat)) &&
    !(isAudioMime && AZURE_STT_ACCEPTED_FORMATS.includes(rawFormat))
  ) {
    throw new STTRefusalError(415, `The audio file format ${rawFormat} is not accepted`);
  }

  const formData = new FormData();
  formData.append('file', audioBuffer, {
    filename: audioFile.originalname,
    contentType: audioFile.mimetype,
  });

  const validLanguage = getValidatedLanguageCode(language);
  if (validLanguage) {
    formData.append('language', validLanguage);
  }

  const headers: Record<string, string> = {
    ...(apiKey && { 'api-key': apiKey }),
    ...formData.getHeaders(),
  };

  return [url, formData, headers];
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

/**
 * Validates an STT HTTP response and returns the trimmed transcript text (which may be empty).
 */
export function extractSTTResponseText(response: {
  status?: number;
  data?: { text?: unknown } | null;
}): string {
  if (response.status !== 200) {
    throw new Error('Invalid response from the STT API');
  }
  if (!response.data || typeof response.data.text !== 'string') {
    throw new Error('Missing data in response from the STT API');
  }
  return response.data.text.trim();
}

/**
 * Ensures an STT transcript contains usable text, throwing `EmptyExtractedTextError` (HTTP 400)
 * when blank or missing.
 */
export function assertUsableSTTTranscript(text: unknown): string {
  if (typeof text !== 'string' || !hasUsableExtractedText(text)) {
    throw new EmptyExtractedTextError('STT service returned no readable text');
  }
  return text;
}

/** Refusal of an STT audio payload detected before calling the speech provider. */
export class STTRefusalError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'STTRefusalError';
    this.status = status;
  }
}

const STT_REFUSAL_RESPONSES: ReadonlyMap<
  number,
  { readonly status: number; readonly code: STTErrorCode; readonly message: string }
> = new Map([
  [
    400,
    {
      status: 400,
      code: STTErrorCode.AUDIO_REJECTED,
      message: 'com_ui_speech_transcription_failed',
    },
  ],
  [
    413,
    {
      status: 413,
      code: STTErrorCode.AUDIO_TOO_LARGE,
      message: 'com_ui_speech_audio_too_large',
    },
  ],
  [
    415,
    {
      status: 415,
      code: STTErrorCode.UNSUPPORTED_AUDIO,
      message: 'com_ui_speech_audio_unsupported',
    },
  ],
  [
    429,
    {
      status: 429,
      code: STTErrorCode.RATE_LIMITED,
      message: 'com_ui_speech_busy',
    },
  ],
]);

const STT_NETWORK_ERROR_REASONS: ReadonlyMap<string, 'timeout' | 'unreachable'> = new Map([
  ['ECONNABORTED', 'timeout'],
  ['ETIMEDOUT', 'timeout'],
  ['ECONNREFUSED', 'unreachable'],
  ['ENOTFOUND', 'unreachable'],
  ['EHOSTUNREACH', 'unreachable'],
  ['ENETUNREACH', 'unreachable'],
  ['EAI_AGAIN', 'unreachable'],
  ['ECONNRESET', 'unreachable'],
  ['ERR_NETWORK', 'unreachable'],
]);

function getSafeSTTLogMetadata(
  error: unknown,
): SafeErrorMetadata & { readonly reason?: 'timeout' | 'unreachable' } {
  const metadata = getSafeErrorMetadata(error);
  if (metadata.status !== undefined) {
    return metadata;
  }
  if (getOutboundTimeout(error) || (error instanceof Error && error.name === 'TimeoutError')) {
    return { ...metadata, reason: 'timeout' };
  }
  const nestedErrors =
    error instanceof Error ? (error as Error & { errors?: unknown }).errors : undefined;
  const nested: unknown[] = Array.isArray(nestedErrors) ? nestedErrors : [];
  const candidates = [error, error instanceof Error ? error.cause : undefined, ...nested];
  for (const candidate of candidates) {
    if (!(candidate instanceof Error)) {
      continue;
    }
    const code = (candidate as Error & { code?: unknown }).code;
    const reason = typeof code === 'string' ? STT_NETWORK_ERROR_REASONS.get(code) : undefined;
    if (reason != null) {
      return { ...metadata, reason };
    }
  }
  return metadata;
}

function formatSTTErrorLogMessage(
  metadata: SafeErrorMetadata & { readonly reason?: 'timeout' | 'unreachable' },
): string {
  if (metadata.status !== undefined) {
    return `[STT] An error occurred while processing the audio (status ${metadata.status}):`;
  }
  if (metadata.reason !== undefined) {
    return `[STT] An error occurred while processing the audio (${metadata.reason}):`;
  }
  return '[STT] An error occurred while processing the audio:';
}

/**
 * Sends a 401 reauth response, 400 with a stable code for empty transcripts without error
 * logging, mapped 4xx refusal responses without provider text, or 500 for unexpected failures.
 */
export function handleSTTServiceError(error: unknown, res: Response): void {
  if (sendOpenIDReauthResponse(error, res)) {
    return;
  }
  if (error instanceof EmptyExtractedTextError) {
    res.status(error.userErrorStatusCode).json({
      code: STTErrorCode.EMPTY_TRANSCRIPT,
      message: error.message,
    });
    return;
  }
  const metadata = getSafeSTTLogMetadata(error);
  logger.error(formatSTTErrorLogMessage(metadata), metadata);
  const refusal = metadata.status != null ? STT_REFUSAL_RESPONSES.get(metadata.status) : undefined;
  if (refusal) {
    res.status(refusal.status).json({ code: refusal.code, message: refusal.message });
    return;
  }
  res.sendStatus(500);
}

import { setTimeout as delay } from 'node:timers/promises';
import { logger, scopedCacheKey } from '@librechat/data-schemas';
import {
  Time,
  TTSProviders,
  getSpeechText,
  extractEnvVariable,
  extractVariableName,
  findLastSeparatorIndex,
  MAX_TTS_PREFETCH_CHUNKS,
  isSpeechProviderConfigured,
  DEFAULT_TTS_PREFETCH_CHUNKS,
} from 'librechat-data-provider';
import type { TMessage, TCustomConfig } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { AxiosRequestConfig } from 'axios';
import type { Readable } from 'node:stream';
import type { Response } from 'express';
import type { RequestUser, SpeechTransport } from '~/types';
import {
  isClientDisconnect,
  logAxiosError,
  pipeSegment,
  PrefetchCanceledError,
  addConfiguredHeaders,
} from '~/utils';
import { guardStoredRequest, warnOnce } from '~/endpoints/address';
import { applySSRFSafeAgentIfDirect } from '~/auth/agent';
import { sendOpenIDReauthResponse } from '~/utils/oidc';
import { applyAxiosProxyConfig } from '~/utils/proxy';
import { resolveConfigSecret } from '~/admin/secrets';
import { genAzureEndpoint } from '~/utils/azure';
import { toSpokenText } from './spoken';

const DEFAULT_OPENAI_TTS_URL = 'https://api.openai.com/v1/audio/speech';

export function selectTTSVoice(
  voices: string[],
  requested: unknown,
  provider: string,
  pick: (choices: string[]) => string,
): string | undefined {
  if (voices.length === 0) {
    return undefined;
  }
  const concrete = (voice: string) => voice.trim() !== '' && voice.toUpperCase() !== 'ALL';
  if (typeof requested === 'string' && concrete(requested)) {
    if (voices.includes(requested)) {
      return requested;
    }
    // ElevenLabs uses the ID as a URL path segment.
    if (
      voices.includes('ALL') &&
      (provider !== TTSProviders.ELEVENLABS || /^[a-zA-Z0-9_-]+$/.test(requested))
    ) {
      return requested;
    }
  }
  const choices = voices.filter(concrete);
  return choices.length ? pick(choices) : undefined;
}

type SpeechHost = { url?: string; instanceName?: string };

/** `appConfig.config` is librechat.yaml itself; `appConfig.speech` has stored overrides merged in. */
export function getSpeechTransport(
  appConfig: Pick<AppConfig, 'config' | 'speech'> | undefined,
  section: 'stt' | 'tts',
  provider: string,
): SpeechTransport {
  const find = (config?: Partial<Record<string, unknown>>) =>
    config?.[provider] as SpeechHost | undefined;
  const host = find(appConfig?.speech?.[section]);
  const operator = find(appConfig?.config?.speech?.[section]);
  return {
    allowedAddresses: appConfig?.speech?.[section]?.allowedAddresses,
    operatorHost:
      operator != null &&
      operator.url === host?.url &&
      operator.instanceName === host?.instanceName,
  };
}

/** Behind a proxy, only a host the operator set may be left for the proxy to resolve. */
export function applySpeechTransport(
  config: AxiosRequestConfig,
  url: string,
  { allowedAddresses, operatorHost }: SpeechTransport = {},
): void {
  if (operatorHost) {
    applyAxiosProxyConfig(config, url);
  } else {
    guardStoredRequest(config, url, allowedAddresses);
  }
  applySSRFSafeAgentIfDirect(config, url, allowedAddresses);
}

export interface OpenAITTSSchema {
  url?: string;
  headers?: Record<string, string>;
  apiKey?: string;
  model?: string;
  voices?: string[];
  backend?: string;
}

export interface OpenAITTSRequestData {
  input: string;
  model?: string;
  voice?: string;
  backend?: string;
}

export interface OpenAITTSHeaders {
  'Content-Type': 'application/json';
  Authorization?: string;
  [key: string]: string | undefined;
}

/**
 * Drops blank values and unexpanded `${VAR}` placeholders after `resolveConfigSecret` so
 * speech requests never emit `Bearer undefined` or literal `${VAR}` headers, logging once
 * per unresolved variable name.
 */
export function normalizeSpeechApiKey(resolved?: string): string {
  if (typeof resolved !== 'string') {
    return '';
  }
  const trimmed = resolved.trim();
  if (!trimmed) {
    return '';
  }
  const variable = extractVariableName(trimmed);
  if (variable !== null) {
    warnOnce(
      `[Speech] Environment variable "${variable}" for speech apiKey is not set or not allowed; omitting the API key.`,
    );
    return '';
  }
  return trimmed;
}

/**
 * Prepares the URL, JSON payload, and headers for an OpenAI-compatible TTS request.
 */
export function prepareOpenAITTSRequest(
  schema: OpenAITTSSchema | undefined,
  input: string,
  voice?: string,
  user?: Partial<RequestUser>,
): [string, OpenAITTSRequestData, OpenAITTSHeaders] {
  const url = extractEnvVariable(schema?.url || '') || DEFAULT_OPENAI_TTS_URL;

  if (
    schema?.voices &&
    schema.voices.length > 0 &&
    (!voice || !schema.voices.includes(voice)) &&
    !schema.voices.includes('ALL')
  ) {
    throw new Error(`Voice ${voice} is not available.`);
  }

  const data: OpenAITTSRequestData = {
    input,
    model: schema?.model,
    voice: schema?.voices && schema.voices.length > 0 ? voice : undefined,
    backend: schema?.backend,
  };

  const apiKey = normalizeSpeechApiKey(resolveConfigSecret(schema?.apiKey));
  const baseHeaders: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(apiKey && { Authorization: `Bearer ${apiKey}` }),
  };
  const headers = addConfiguredHeaders(baseHeaders, schema?.headers, user) as OpenAITTSHeaders;

  return [url, data, headers];
}

export interface AzureOpenAITTSSchema {
  instanceName?: string;
  deploymentName?: string;
  apiVersion?: string;
  apiKey?: string;
  model?: string;
  voices?: string[];
}

export interface AzureOpenAITTSRequestData {
  model?: string;
  input: string;
  voice?: string;
}

export interface AzureOpenAITTSHeaders {
  'Content-Type': 'application/json';
  'api-key'?: string;
}

/**
 * Prepares the URL, JSON payload, and headers for an Azure OpenAI TTS request.
 */
export function prepareAzureOpenAITTSRequest(
  schema: AzureOpenAITTSSchema | undefined,
  input: string,
  voice?: string,
): [string, AzureOpenAITTSRequestData, AzureOpenAITTSHeaders] {
  const url = `${genAzureEndpoint({
    azureOpenAIApiInstanceName: extractEnvVariable(schema?.instanceName || ''),
    azureOpenAIApiDeploymentName: extractEnvVariable(schema?.deploymentName || ''),
  })}/audio/speech?api-version=${extractEnvVariable(schema?.apiVersion || '')}`;

  if (
    schema?.voices &&
    schema.voices.length > 0 &&
    (!voice || !schema.voices.includes(voice)) &&
    !schema.voices.includes('ALL')
  ) {
    throw new Error(`Voice ${voice} is not available.`);
  }

  const data: AzureOpenAITTSRequestData = {
    model: schema?.model != null ? extractEnvVariable(schema.model) : undefined,
    input,
    voice: schema?.voices && schema.voices.length > 0 ? voice : undefined,
  };

  const apiKey = normalizeSpeechApiKey(resolveConfigSecret(schema?.apiKey));
  const headers: AzureOpenAITTSHeaders = {
    'Content-Type': 'application/json',
    ...(apiKey && { 'api-key': apiKey }),
  };

  return [url, data, headers];
}

export interface ElevenLabsVoiceSettings {
  similarity_boost?: number;
  stability?: number;
  style?: number;
  use_speaker_boost?: boolean;
}

export interface ElevenLabsTTSSchema {
  url?: string;
  apiKey?: string;
  model?: string;
  voices?: string[];
  voice_settings?: ElevenLabsVoiceSettings;
  pronunciation_dictionary_locators?: string[];
}

export interface ElevenLabsTTSRequestData {
  model_id?: string;
  text: string;
  voice_settings: ElevenLabsVoiceSettings;
  pronunciation_dictionary_locators?: string[];
}

export interface ElevenLabsTTSHeaders {
  'Content-Type': 'application/json';
  'xi-api-key'?: string;
  Accept: 'audio/mpeg';
}

/**
 * Prepares the URL, JSON payload, and headers for an ElevenLabs TTS request.
 */
export function prepareElevenLabsTTSRequest(
  schema: ElevenLabsTTSSchema | undefined,
  input: string,
  voice?: string,
  stream?: boolean,
): [string, ElevenLabsTTSRequestData, ElevenLabsTTSHeaders] {
  const url =
    extractEnvVariable(schema?.url || '') ||
    `https://api.elevenlabs.io/v1/text-to-speech/${voice}${stream ? '/stream' : ''}`;

  const voices = schema?.voices ?? [];
  if ((!voice || !voices.includes(voice)) && !voices.includes('ALL')) {
    throw new Error(`Voice ${voice} is not available.`);
  }

  const data: ElevenLabsTTSRequestData = {
    model_id: schema?.model,
    text: input,
    voice_settings: {
      similarity_boost: schema?.voice_settings?.similarity_boost,
      stability: schema?.voice_settings?.stability,
      style: schema?.voice_settings?.style,
      use_speaker_boost: schema?.voice_settings?.use_speaker_boost,
    },
    pronunciation_dictionary_locators: schema?.pronunciation_dictionary_locators,
  };

  const apiKey = normalizeSpeechApiKey(resolveConfigSecret(schema?.apiKey));
  const headers: ElevenLabsTTSHeaders = {
    'Content-Type': 'application/json',
    ...(apiKey && { 'xi-api-key': apiKey }),
    Accept: 'audio/mpeg',
  };

  return [url, data, headers];
}

export interface LocalAITTSSchema {
  url?: string;
  apiKey?: string;
  voices?: string[];
  backend?: string;
}

export interface LocalAITTSRequestData {
  input: string;
  model?: string;
  backend?: string;
}

export interface LocalAITTSHeaders {
  'Content-Type': 'application/json';
  Authorization?: string;
}

/**
 * Prepares the URL, JSON payload, and headers for a LocalAI TTS request.
 */
export function prepareLocalAITTSRequest(
  schema: LocalAITTSSchema | undefined,
  input: string,
  voice?: string,
): [string, LocalAITTSRequestData, LocalAITTSHeaders] {
  const url = extractEnvVariable(schema?.url || '');

  if (
    schema?.voices &&
    schema.voices.length > 0 &&
    (!voice || !schema.voices.includes(voice)) &&
    !schema.voices.includes('ALL')
  ) {
    throw new Error(`Voice ${voice} is not available.`);
  }

  const data: LocalAITTSRequestData = {
    input,
    model: schema?.voices && schema.voices.length > 0 ? voice : undefined,
    backend: schema?.backend,
  };

  const apiKey = normalizeSpeechApiKey(resolveConfigSecret(schema?.apiKey));
  const headers: LocalAITTSHeaders = {
    'Content-Type': 'application/json',
    ...(apiKey && { Authorization: `Bearer ${apiKey}` }),
  };

  return [url, data, headers];
}

/** Sends a 401 reauth response for OpenID token errors or logs and replies 500 for TTS failures. */
export function handleTTSServiceError(error: unknown, res: Response, message: string): void {
  if (sendOpenIDReauthResponse(error, res)) {
    return;
  }
  logAxiosError({ message, error });
  if (!res.headersSent) {
    res.status(500).send('An error occurred');
  }
}

const MAX_NOT_FOUND_COUNT = 6;
const MAX_NO_CHANGE_COUNT = 10;
/** How long automatic playback waits before reading a message with no new text again. */
const POLL_INTERVAL_MS = 1250;

export type SpeechChunk = { text: string; isFinished: boolean };

type CachedSpeech = string | { text: string; complete?: boolean };

export interface SpeechMessageCache {
  get(key: string): Promise<CachedSpeech | null | undefined>;
  set(key: string, value: CachedSpeech, ttl?: number): unknown;
}

/** Public TTS settings for the browser. Provider credentials stay on the server. */
export function getPublicTTSSettings(tts: NonNullable<TCustomConfig['speech']>['tts']): {
  ttsExternal: boolean;
  cacheMaxEntries?: number;
} {
  const hasNonProviderSetting =
    tts?.cacheMaxEntries != null ||
    tts?.prefetchChunks != null ||
    tts?.maxInputChars != null ||
    tts?.allowedAddresses != null;
  return {
    ttsExternal: hasNonProviderSetting ? isSpeechProviderConfigured(tts) : !!tts,
    cacheMaxEntries: tts?.cacheMaxEntries,
  };
}

/** Default cap on the text one text-to-speech request may synthesize. */
export const DEFAULT_TTS_MAX_INPUT_CHARS = 20_000;
export { DEFAULT_TTS_PREFETCH_CHUNKS, MAX_TTS_PREFETCH_CHUNKS };

/** Lengths only: the text itself may be private. */
function warnSpeechCapped(length: number, maxInputChars: number): void {
  logger.warn(
    `[TTS] Text of ${length} characters exceeds speech.tts.maxInputChars (${maxInputChars}); reading the first ${maxInputChars}`,
  );
}

/** Isolates cached message text by tenant and caller, including across rolling upgrades. */
export function getSpeechMessageCacheKey(user: string, messageId: string): string {
  return scopedCacheKey(`tts:${JSON.stringify([user, messageId])}`);
}

/**
 * Polls a message for the next text to stream as speech. Each call returns the chunks
 * finalized since the previous one, or an error string once the message stays missing or
 * unchanged too long. Only the answer is spoken: reasoning never reaches the chunks.
 * Must be created within the request's tenant scope, which the cache key captures.
 */
export function createSpeechChunkProcessor({
  user,
  messageId,
  cache,
  getMessage,
  maxInputChars = DEFAULT_TTS_MAX_INPUT_CHARS,
}: {
  user: string;
  messageId?: string;
  cache: SpeechMessageCache;
  getMessage: (filter: { user: string; messageId: string }) => Promise<TMessage | null>;
  /** Speech stops here: text past the cap is never sent to the provider. */
  maxInputChars?: number;
}): () => Promise<SpeechChunk[] | string> {
  if (!messageId) {
    throw new Error('Message ID is required');
  }

  let notFoundCount = 0;
  let noChangeCount = 0;
  let processedText = '';
  let warnedCap = false;
  const cacheKey = getSpeechMessageCacheKey(user, messageId);

  return async function processChunks() {
    if (notFoundCount >= MAX_NOT_FOUND_COUNT) {
      return `Message not found after ${MAX_NOT_FOUND_COUNT} attempts`;
    }

    if (noChangeCount >= MAX_NO_CHANGE_COUNT) {
      return `No change in message after ${MAX_NO_CHANGE_COUNT} attempts`;
    }

    const message: CachedSpeech | TMessage | null =
      (await cache.get(cacheKey)) || (await getMessage({ user, messageId }));

    if (!message) {
      notFoundCount++;
      return [];
    }

    const written = typeof message === 'string' ? message : getSpeechText(message);
    const fullText = typeof message === 'string' ? message : toSpokenText(written);
    /** Only drawings that have no words: nothing can be said, and nothing more will come. */
    if (written.trim() && !fullText.trim()) {
      return [{ text: '', isFinished: true }];
    }
    cache.set(cacheKey, { text: fullText, complete: true }, Time.FIVE_MINUTES);
    /** A message longer than the cap is read up to the cap, as if it ended there. */
    const capped = fullText.length >= maxInputChars;
    const text = capped ? fullText.slice(0, maxInputChars) : fullText;
    if (fullText.length > maxInputChars && !warnedCap) {
      warnedCap = true;
      warnSpeechCapped(fullText.length, maxInputChars);
    }
    const complete =
      capped ||
      (typeof message !== 'string' && (!('complete' in message) || message.complete !== false));

    if (text === processedText) {
      noChangeCount++;
    }

    const remainingText = text.slice(processedText.length);
    const chunks: SpeechChunk[] = [];

    if (!complete && remainingText.length >= 20) {
      const separatorIndex = findLastSeparatorIndex(remainingText);
      if (separatorIndex !== -1) {
        const chunkText = remainingText.slice(0, separatorIndex + 1);
        chunks.push({ text: chunkText, isFinished: false });
        processedText += chunkText;
      } else {
        chunks.push({ text: remainingText, isFinished: false });
        processedText = text;
      }
    } else if (complete && remainingText.trim().length > 0) {
      chunks.push({ text: remainingText.trim(), isFinished: true });
      processedText = text;
    }

    return chunks;
  };
}

/**
 * Speaks a message while it is written: reads its finished text with `poll`, synthesizes each
 * chunk and writes the audio into `res` until the last chunk is spoken. Once `signal` aborts (the
 * client left), the message is not read again and no provider request is made for it.
 */
export async function streamSpeech({
  res,
  poll,
  signal,
  synthesize,
}: {
  res: Response;
  /** The chunk processor from `createSpeechChunkProcessor`. */
  poll: () => Promise<SpeechChunk[] | string>;
  /** Aborts when the client leaves, as the one from `abortOnClose(res)` does. */
  signal: AbortSignal;
  /** One provider request for `text`, resolving to its audio. */
  synthesize: (text: string) => Promise<Readable>;
}): Promise<void> {
  try {
    while (!signal.aborted) {
      const chunks = await poll();
      if (typeof chunks === 'string') {
        logger.error(`Error processing audio stream updates: ${chunks}`);
        res.status(500).end();
        return;
      }

      if (chunks.length === 0) {
        try {
          await delay(POLL_INTERVAL_MS, undefined, { signal });
        } catch (error) {
          if (signal.aborted) {
            return;
          }
          throw error;
        }
        continue;
      }

      for (const chunk of chunks) {
        /** The client can leave while the message is read or a segment is written. */
        if (signal.aborted) {
          return;
        }
        if (chunk.isFinished && !chunk.text) {
          res.end();
          return;
        }
        try {
          const audio = await synthesize(chunk.text);
          await pipeSegment(audio, res, { end: chunk.isFinished });
        } catch (error) {
          const headersAlreadySent = res.headersSent;
          if (sendOpenIDReauthResponse(error, res)) {
            if (headersAlreadySent && !res.destroyed) {
              res.destroy();
            }
            return;
          }
          logAxiosError({
            message: `[TTS] Error processing an audio stream update of ${chunk.text.length} characters:`,
            error,
          });
          if (!res.headersSent) {
            res.status(500).end();
          }
          return;
        }
        if (chunk.isFinished) {
          return;
        }
      }
    }
  } catch (error) {
    logAxiosError({ message: '[TTS] Failed to fetch audio:', error });
    if (!res.headersSent) {
      res.status(500).end();
    }
  }
}

type PrefetchedChunk = {
  promise: Promise<Readable>;
  stream?: Readable;
  streamError?: Error;
  closedPrematurely?: boolean;
  detach?: () => void;
};

function resolvePrefetchChunks(prefetchChunks?: number): number {
  if (typeof prefetchChunks !== 'number' || !Number.isFinite(prefetchChunks)) {
    return DEFAULT_TTS_PREFETCH_CHUNKS;
  }
  return Math.min(MAX_TTS_PREFETCH_CHUNKS, Math.max(1, Math.trunc(prefetchChunks)));
}

function destroyBufferedStream(stream?: Readable): void {
  if (!stream) {
    return;
  }
  if (typeof stream.on === 'function') {
    stream.on('error', () => undefined);
  }
  if (typeof stream.destroy === 'function' && !stream.destroyed) {
    stream.destroy();
  }
}

/**
 * Synthesizes pre-split read-aloud `chunks` with bounded concurrency and streams their audio into
 * `res` in chunk order. At most `prefetchChunks` provider requests stay in flight at once; each
 * request follows `signal` (client disconnect) and an internal run signal that cancels remaining
 * prefetches and tears down buffered streams if any earlier chunk fails.
 */
export async function streamSpeechChunks({
  res,
  chunks,
  signal,
  synthesize,
  prefetchChunks,
  userId,
}: {
  res: Response;
  chunks: SpeechChunk[];
  /** Aborts when the client leaves, as the one from `abortOnClose(res)` does. */
  signal: AbortSignal;
  /** One provider request for `text`, resolving to its audio stream. */
  synthesize: (text: string, requestSignal: AbortSignal) => Promise<Readable>;
  /** Maximum concurrent provider requests in flight; defaults to `DEFAULT_TTS_PREFETCH_CHUNKS`. */
  prefetchChunks?: number;
  /** Optional user identifier for debug logging. */
  userId?: string;
}): Promise<void> {
  if (signal.aborted) {
    return;
  }

  const endIndex = chunks.findIndex((chunk) => chunk.isFinished);
  const activeChunks = endIndex === -1 ? chunks : chunks.slice(0, endIndex + 1);
  if (activeChunks.length === 0) {
    if (!res.headersSent && !res.writableEnded && !res.destroyed) {
      res.end();
    }
    return;
  }

  const concurrency = resolvePrefetchChunks(prefetchChunks);
  const runController = new AbortController();
  const runSignal = AbortSignal.any([signal, runController.signal]);
  const pending = new Map<number, PrefetchedChunk>();
  let stopped = false;
  let completed = false;
  let anyPrefetchFailed = false;

  const startChunk = (index: number): void => {
    const chunk = activeChunks[index];
    if (!chunk || stopped || anyPrefetchFailed || runSignal.aborted) {
      return;
    }

    let promise: Promise<Readable>;
    try {
      promise = Promise.resolve(synthesize(chunk.text, runSignal));
    } catch (error) {
      promise = Promise.reject(error);
    }

    const entry: PrefetchedChunk = { promise };
    pending.set(index, entry);

    /**
     * Attach settlement and stream listeners right away so a rejected prefetch never becomes an
     * unhandled rejection and a buffered stream that errors or closes while waiting behind earlier
     * chunks cannot crash the process or hang `pipeSegment`.
     */
    promise.then(
      (stream) => {
        try {
          if (stopped || runSignal.aborted) {
            destroyBufferedStream(stream);
            return;
          }
          entry.stream = stream;
          if (stream == null || typeof stream.on !== 'function') {
            return;
          }
          if (stream.errored) {
            entry.streamError = stream.errored;
            anyPrefetchFailed = true;
            return;
          }
          if (stream.destroyed && !stream.readableEnded) {
            entry.closedPrematurely = true;
            anyPrefetchFailed = true;
            return;
          }
          const onError = (error: Error): void => {
            entry.streamError = error;
            anyPrefetchFailed = true;
          };
          const onClose = (): void => {
            if (!stream.readableEnded && !entry.streamError) {
              entry.closedPrematurely = true;
              anyPrefetchFailed = true;
            }
          };
          stream.on('error', onError);
          stream.on('close', onClose);
          entry.detach = () => {
            stream.off('error', onError);
            stream.off('close', onClose);
          };
        } catch (error) {
          entry.streamError = error instanceof Error ? error : new Error(String(error));
          anyPrefetchFailed = true;
        }
      },
      () => {
        anyPrefetchFailed = true;
      },
    );
  };

  try {
    const initialCount = Math.min(concurrency, activeChunks.length);
    for (let i = 0; i < initialCount; i++) {
      startChunk(i);
    }

    for (let index = 0; index < activeChunks.length; index++) {
      if (signal.aborted) {
        return;
      }

      const chunk = activeChunks[index];
      const entry = pending.get(index);
      pending.delete(index);

      try {
        if (!entry) {
          throw new Error('Missing prefetched speech chunk');
        }
        const audio = await entry.promise;
        entry.detach?.();

        if (signal.aborted) {
          destroyBufferedStream(audio);
          return;
        }
        if (entry.streamError) {
          destroyBufferedStream(audio);
          throw entry.streamError;
        }
        if (entry.closedPrematurely || (audio != null && audio.destroyed && !audio.readableEnded)) {
          destroyBufferedStream(audio);
          throw new Error('Audio stream closed before playback');
        }

        logger.debug(`[textToSpeech] user: ${userId} | writing audio stream`);
        if (audio != null && audio.readableEnded) {
          if (chunk.isFinished && !res.writableEnded && !res.destroyed) {
            res.end();
          }
        } else {
          await pipeSegment(audio, res, { end: chunk.isFinished });
        }

        if (chunk.isFinished) {
          completed = true;
          return;
        }

        startChunk(index + concurrency);
      } catch (innerError) {
        const headersAlreadySent = res.headersSent;
        if (sendOpenIDReauthResponse(innerError, res)) {
          if (headersAlreadySent && !res.destroyed) {
            res.destroy();
          }
          return;
        }
        logAxiosError({
          message: `[TTS] Error processing manual update of ${chunk.text.length} characters:`,
          error: innerError,
        });
        if (!signal.aborted && !isClientDisconnect(innerError)) {
          if (!res.headersSent) {
            res.status(500).end();
          } else if (!res.destroyed) {
            res.destroy();
          }
        }
        return;
      }
    }

    completed = true;
    if (!signal.aborted && !res.writableEnded && !res.destroyed) {
      res.end();
    }
  } finally {
    stopped = true;
    if (!completed && !signal.aborted) {
      runController.abort(new PrefetchCanceledError());
    }
    for (const entry of pending.values()) {
      entry.detach?.();
      destroyBufferedStream(entry.stream);
    }
    pending.clear();
  }
}

/**
 * The part of `input` one text-to-speech request may synthesize: the text up to the cap, so
 * one request cannot fan out into an unbounded number of paid provider calls. Longer text is
 * read up to the cap, the same as automatic playback of a long message.
 */
export function capSpeechInput(input: unknown, ttsConfig?: { maxInputChars?: number }): string {
  /** A request body can carry any JSON; only text is spoken, so the cap always counts characters. */
  if (typeof input !== 'string') {
    return '';
  }
  const maxInputChars = ttsConfig?.maxInputChars ?? DEFAULT_TTS_MAX_INPUT_CHARS;
  if (input.length <= maxInputChars) {
    return input;
  }
  warnSpeechCapped(input.length, maxInputChars);
  return input.slice(0, maxInputChars);
}

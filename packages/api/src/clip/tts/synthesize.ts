import { logger } from '@librechat/data-schemas';
import type {
  DiscoveredCapabilities,
  ModelDiscovery,
  ResolvedTtsSelection,
  TtsFormat,
} from './registry';
import type { SpeechFetch } from '~/speech/client';
import type { SpeechTarget } from '~/speech/types';
import type { FfmpegRunner } from './convert';
import type { TtsRequest } from './adapters';
import { TtsError, badParam, errorForStatus, isRetryable } from './errors';
import { authHeaders, providerPreferences } from '~/speech/client';
import { adapterFor, providerFormat } from './adapters';
import { resolveTtsSelection } from './registry';
import { wavToMp3 } from './convert';

export interface TtsSynthesisOptions {
  target: SpeechTarget;
  request: TtsRequest;
  timeoutMs: number;
  fetch?: SpeechFetch;
  discovery?: ModelDiscovery;
  ffmpeg?: FfmpegRunner;
  /** Extra tries after a 429 or 502 (default 2); other failures are never repeated */
  retries?: number;
  /** First wait before a retry in ms, doubled each time (default 800) */
  backoffMs?: number;
  sleep?: (ms: number) => Promise<void>;
  signal?: AbortSignal;
}

export interface TtsSynthesisResult {
  audio: Buffer;
  /** `pcm` is raw samples the caller wraps; `wav` and `mp3` are complete files */
  format: TtsFormat;
  mime: string;
  /** OpenRouter `X-Generation-Id`, for cost lookup and support */
  generationId?: string;
  selection: ResolvedTtsSelection;
}

const MAX_RETRY_WAIT_MS = 10_000;
const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

const MIME: Record<TtsFormat, string> = { wav: 'audio/wav', mp3: 'audio/mpeg', pcm: 'audio/pcm' };

/**
 * Accepts only audio. A JSON or HTML body (an error page with a 200) is refused before anything
 * is saved; raw PCM may come as an octet stream. A WAV must start with the RIFF header.
 */
export function checkAudioResponse(
  contentType: string | null,
  format: TtsFormat,
  audio: Buffer,
): void {
  const type = (contentType ?? '').split(';')[0].trim().toLowerCase();
  const ok = type.startsWith('audio/') || (format === 'pcm' && type === 'application/octet-stream');
  if (!ok) {
    throw new TtsError('bad_content_type', 'The speech provider did not return audio.');
  }
  if (audio.length === 0) {
    throw new TtsError('empty_audio', 'The speech provider returned no audio.');
  }
  if (format === 'wav' && audio.subarray(0, 4).toString('latin1') !== 'RIFF') {
    throw new TtsError('bad_content_type', 'The speech provider did not return a WAV file.');
  }
}

async function errorOf(response: Response): Promise<TtsError> {
  const generationId = response.headers.get('x-generation-id') ?? undefined;
  let param: string | undefined;
  if (response.status === 400) {
    try {
      param = badParam(JSON.parse(await response.text()));
    } catch {
      param = undefined;
    }
  }
  const error = errorForStatus(response.status, { param, generationId });
  const wait = Number(response.headers.get('retry-after'));
  return Object.assign(error, {
    retryAfterMs: Number.isFinite(wait) && wait > 0 ? wait * 1000 : undefined,
  });
}

async function attempt(
  options: TtsSynthesisOptions,
  body: Record<string, unknown>,
): Promise<{ response: Response; started: number }> {
  const { target } = options;
  const doFetch: SpeechFetch = options.fetch ?? ((url, init) => fetch(url, init));
  const provider = providerPreferences(target);
  const payload = provider ? { ...body, provider } : body;
  const timeout = AbortSignal.timeout(options.timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const started = Date.now();
  let response: Response;
  try {
    response = await doFetch(`${target.baseURL.replace(/\/+$/, '')}/audio/speech`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders(target) },
      body: JSON.stringify(payload),
      signal,
    });
  } catch (error) {
    /** The call may have been processed: never repeated here. */
    throw new TtsError(
      'unknown_outcome',
      'The speech request did not finish; its outcome is unknown.',
      {
        cause: error,
      },
    );
  }
  if (!response.ok) {
    throw await errorOf(response);
  }
  return { response, started };
}

/**
 * Makes speech for one request: validates the selection, builds the family's body, calls
 * OpenRouter, checks status and Content-Type, reads the bytes (never `response.json()` on
 * success), and makes mp3 from Gemini's WAV when mp3 was chosen. A line of text is never logged;
 * only model, status, size, time and the generation id are.
 */
export async function synthesizeTts(options: TtsSynthesisOptions): Promise<TtsSynthesisResult> {
  const { request } = options;
  let discovered: DiscoveredCapabilities | undefined;
  try {
    discovered = await options.discovery?.capabilities(request.modelId);
  } catch {
    discovered = undefined;
  }
  const selection = resolveTtsSelection(
    {
      modelId: request.modelId,
      voiceId: request.voiceId ?? request.turns?.[0]?.voiceId,
      personaId: request.personaId,
      stylePreset: request.stylePreset,
      format: request.format,
    },
    discovered,
  );
  const body = adapterFor(selection.model.family).build(request, selection);
  const sleep = options.sleep ?? defaultSleep;
  const retries = options.retries ?? 2;
  let wait = options.backoffMs ?? 800;

  for (let tries = 0; ; tries++) {
    try {
      const { response, started } = await attempt(options, body);
      const generationId = response.headers.get('x-generation-id') || undefined;
      const sent = providerFormat(selection);
      const audio = Buffer.from(await response.arrayBuffer());
      try {
        checkAudioResponse(response.headers.get('content-type'), sent, audio);
      } catch (error) {
        logger.warn(
          `[clip] tts bad response model=${selection.model.id} generation=${generationId ?? '-'}`,
        );
        throw error instanceof TtsError ? Object.assign(error, { generationId }) : error;
      }
      logger.info(
        `[clip] tts ok model=${selection.model.id} format=${sent} bytes=${audio.length} ms=${Date.now() - started} generation=${generationId ?? '-'}`,
      );
      if (selection.format === 'mp3' && sent === 'wav') {
        return {
          audio: await wavToMp3(audio, options.ffmpeg),
          format: 'mp3',
          mime: MIME.mp3,
          generationId,
          selection,
        };
      }
      return { audio, format: sent, mime: MIME[sent], generationId, selection };
    } catch (error) {
      if (!(error instanceof TtsError)) {
        throw error;
      }
      logger.warn(
        `[clip] tts failed model=${selection.model.id} code=${error.code} status=${error.status ?? '-'} generation=${error.generationId ?? '-'}`,
      );
      if (!isRetryable(error) || tries >= retries) {
        throw error;
      }
      const hinted = (error as TtsError & { retryAfterMs?: number }).retryAfterMs;
      await sleep(Math.min(hinted ?? wait, MAX_RETRY_WAIT_MS));
      wait *= 2;
    }
  }
}

/**
 * Speaks a dialogue. Gemini takes the turns in one call. ElevenLabs takes a string, so each turn
 * is its own call and the results are joined in order (mp3 frames or raw PCM; WAV files are never
 * joined byte by byte, a WAV request for it is refused by the format check).
 */
export async function synthesizeTurns(options: TtsSynthesisOptions): Promise<TtsSynthesisResult> {
  const { request } = options;
  const turns = request.turns ?? [];
  const model = resolveTtsSelection({
    modelId: request.modelId,
    voiceId: turns[0]?.voiceId ?? request.voiceId,
  }).model;
  if (model.family === 'gemini') {
    return synthesizeTts(options);
  }
  const parts: TtsSynthesisResult[] = [];
  for (const turn of turns) {
    parts.push(
      await synthesizeTts({
        ...options,
        request: {
          modelId: request.modelId,
          text: turn.text,
          voiceId: turn.voiceId,
          stylePreset: turn.stylePreset ?? request.stylePreset,
          personaId: request.personaId,
          toneInstruction: request.toneInstruction,
          toneTag: request.toneTag,
          format: request.format,
        },
      }),
    );
  }
  const first = parts[0];
  if (!first) {
    throw new TtsError('empty_audio', 'There are no turns to speak.');
  }
  return { ...first, audio: Buffer.concat(parts.map((part) => part.audio)) };
}

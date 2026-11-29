import type { SpeechFetch } from '~/speech/client';
import type { StylePreset } from './styles';
import { isStylePreset, styleSupported, stylesFor } from './styles';
import { PERSONAS, isPersonaId } from './personas';
import { TtsError } from './errors';

export type TtsFamily = 'gemini' | 'elevenlabs';
export type TtsFormat = 'wav' | 'pcm' | 'mp3';

export interface TtsModel {
  id: string;
  label: string;
  family: TtsFamily;
  /** Formats the OpenRouter route returns. Gemini has no mp3 (WAV is converted on the server) */
  formats: readonly TtsFormat[];
  /** Format used when the voice entry sets none */
  defaultFormat: TtsFormat;
  /** How performance is controlled */
  control: 'instructions' | 'tags';
  /** Accepts an array of turns as `input` (Gemini only) */
  dialogue: boolean;
  /** Voices offered for preview. Starting points, not native Persian voices */
  voices: readonly string[];
  /** Whether OpenRouter lists the model on its EU in-region route (per OpenRouter guidance) */
  euInRegion: boolean;
}

const GEMINI_VOICES = ['Kore', 'Puck', 'Charon', 'Aoede'] as const;
const ELEVEN_VOICES = ['george', 'sarah', 'alice', 'jessica', 'liam'] as const;

/** The four models of the Persian TTS spec. Defaults are changeable here after real Persian tests. */
export const TTS_MODELS: Readonly<Record<string, TtsModel>> = {
  'google/gemini-3.8-flash-tts': {
    id: 'google/gemini-3.8-flash-tts',
    label: 'Gemini 3.8 Flash TTS',
    family: 'gemini',
    formats: ['wav', 'pcm'],
    defaultFormat: 'wav',
    control: 'instructions',
    dialogue: true,
    voices: GEMINI_VOICES,
    euInRegion: true,
  },
  'google/gemini-3.8-flash-lite-tts': {
    id: 'google/gemini-3.8-flash-lite-tts',
    label: 'Gemini 3.8 Flash Lite TTS',
    family: 'gemini',
    formats: ['wav', 'pcm'],
    defaultFormat: 'wav',
    control: 'instructions',
    dialogue: true,
    voices: GEMINI_VOICES,
    euInRegion: true,
  },
  'elevenlabs/eleven-v4': {
    id: 'elevenlabs/eleven-v4',
    label: 'ElevenLabs Eleven v4',
    family: 'elevenlabs',
    formats: ['mp3', 'pcm'],
    defaultFormat: 'mp3',
    control: 'tags',
    dialogue: false,
    voices: ELEVEN_VOICES,
    euInRegion: false,
  },
  'elevenlabs/eleven-v4-turbo': {
    id: 'elevenlabs/eleven-v4-turbo',
    label: 'ElevenLabs Eleven v4 Turbo',
    family: 'elevenlabs',
    formats: ['mp3', 'pcm'],
    defaultFormat: 'mp3',
    control: 'tags',
    dialogue: false,
    voices: ELEVEN_VOICES,
    euInRegion: false,
  },
};

export const getTtsModel = (id: string | undefined): TtsModel | undefined =>
  id ? TTS_MODELS[id] : undefined;

/** What an entry of `clipTools.voices` asks for. */
export interface TtsSelection {
  modelId: string;
  voiceId?: string;
  personaId?: string;
  stylePreset?: string;
  format?: string;
}

export interface ResolvedTtsSelection {
  model: TtsModel;
  voiceId: string;
  personaId?: keyof typeof PERSONAS;
  stylePreset: StylePreset;
  format: TtsFormat;
}

/** Capabilities read from the API for one model; any field may be missing. */
export interface DiscoveredCapabilities {
  voices?: string[];
  formats?: string[];
}

/** The Persian TTS options of a catalogue entry or a narration voice. */
export interface TtsOptions {
  model?: string;
  format?: string;
  personaId?: string;
  stylePreset?: string;
  textMode?: string;
  /** A narration tone chosen apart from the voice */
  toneId?: string;
}

/**
 * Whether a voice goes through the Persian TTS path. ElevenLabs v4 models always do (they take no
 * `instructions`); a Gemini voice does only when it sets a persona, preset, text mode or the wav
 * or mp3 format, so Gemini voices configured before this keep their old request unchanged.
 */
export function usesPersianTts(voice: TtsOptions): boolean {
  const model = getTtsModel(voice.model);
  if (!model) {
    return false;
  }
  return (
    model.family === 'elevenlabs' ||
    Boolean(voice.personaId || voice.stylePreset || voice.textMode || voice.toneId) ||
    voice.format === 'wav' ||
    voice.format === 'mp3'
  );
}

const refuse = (message: string): TtsError => new TtsError('unsupported_selection', message);

/**
 * Checks model, voice, persona, style and format together and returns the resolved selection.
 * Nothing is changed silently: an unsupported combination throws a TtsError that says which part
 * is wrong. A voice id of one family is never accepted for another. `discovered` (from the API)
 * narrows voices and formats when present, otherwise the registry's lists apply.
 */
export function resolveTtsSelection(
  selection: TtsSelection,
  discovered?: DiscoveredCapabilities,
): ResolvedTtsSelection {
  const model = getTtsModel(selection.modelId);
  if (!model) {
    throw refuse(`Model "${selection.modelId}" is not one of the supported speech models.`);
  }
  if (selection.personaId !== undefined && !isPersonaId(selection.personaId)) {
    throw refuse(`Persona "${selection.personaId}" is unknown.`);
  }
  const persona = selection.personaId
    ? PERSONAS[selection.personaId as keyof typeof PERSONAS]
    : undefined;
  const voiceId = selection.voiceId || persona?.defaultVoiceByModel[model.id];
  if (!voiceId) {
    throw refuse(`Choose a voice for ${model.label}.`);
  }
  const known = discovered?.voices?.length ? discovered.voices : model.voices;
  /** Without a list from the API, a voice that belongs to the other family is refused; others pass. */
  const other = Object.values(TTS_MODELS).find((item) => item.family !== model.family);
  const foreign = Boolean(other?.voices.includes(voiceId));
  if (discovered?.voices?.length ? !known.includes(voiceId) : foreign) {
    throw refuse(
      `Voice "${voiceId}" is not available for ${model.label}. Voice ids differ per model family.`,
    );
  }
  const requested = selection.stylePreset ?? persona?.defaultStyle ?? 'neutral';
  if (!isStylePreset(requested)) {
    throw refuse(`Style "${requested}" is unknown.`);
  }
  if (!styleSupported(model.family, model.id, requested)) {
    throw refuse(
      `Style "${requested}" is not enabled for ${model.label} yet. Available: ${stylesFor(model.family, model.id).join(', ')}.`,
    );
  }
  const format = (selection.format ?? model.defaultFormat) as TtsFormat;
  if (format === 'mp3' && model.family === 'gemini') {
    /** The one conversion that is allowed: WAV from the model, then mp3 made on the server. */
    return { model, voiceId, personaId: persona?.id, stylePreset: requested, format };
  }
  const offered = discovered?.formats?.length
    ? model.formats.filter((item) => discovered.formats?.includes(item))
    : model.formats;
  if (!offered.includes(format)) {
    throw refuse(
      `Format "${format}" is not offered by ${model.label}. Available: ${offered.join(', ')}.`,
    );
  }
  return { model, voiceId, personaId: persona?.id, stylePreset: requested, format };
}

const TTL_MS = 10 * 60 * 1000;

export interface ModelDiscovery {
  /** Capabilities of one model from `GET /audio/speech/models/{author}/{slug}`; undefined when unavailable */
  capabilities: (modelId: string) => Promise<DiscoveredCapabilities | undefined>;
}

const names = (value: unknown, keys: string[]): string[] | undefined => {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const out = value
    .map((item) => {
      if (typeof item === 'string') {
        return item;
      }
      const record = item as Record<string, unknown> | null;
      const found = keys.map((key) => record?.[key]).find((entry) => typeof entry === 'string');
      return typeof found === 'string' ? found : undefined;
    })
    .filter((item): item is string => Boolean(item));
  return out.length > 0 ? out : undefined;
};

/**
 * Reads a model's voices and formats from OpenRouter and keeps them for a short time (a failure is
 * kept too, so a down endpoint is not asked on every line). The response shape is read tolerantly
 * and was not checked against a live key: when it does not parse, the registry lists apply.
 */
export function createModelDiscovery(options: {
  baseURL: string;
  headers: () => Record<string, string>;
  fetch?: SpeechFetch;
  now?: () => number;
  ttlMs?: number;
}): ModelDiscovery {
  const doFetch: SpeechFetch = options.fetch ?? ((url, init) => fetch(url, init));
  const now = options.now ?? ((): number => Date.now());
  const ttl = options.ttlMs ?? TTL_MS;
  const cache = new Map<string, { at: number; value?: DiscoveredCapabilities }>();
  return {
    async capabilities(modelId) {
      const hit = cache.get(modelId);
      if (hit && now() - hit.at < ttl) {
        return hit.value;
      }
      let value: DiscoveredCapabilities | undefined;
      try {
        const response = await doFetch(
          `${options.baseURL.replace(/\/+$/, '')}/audio/speech/models/${modelId}`,
          { method: 'GET', headers: options.headers(), signal: AbortSignal.timeout(8000) },
        );
        if (response.ok) {
          const payload = (await response.json()) as { data?: Record<string, unknown> } & Record<
            string,
            unknown
          >;
          const body = (payload.data ?? payload) as Record<string, unknown>;
          const voices = names(body.voices ?? body.supported_voices, ['id', 'voice_id', 'name']);
          const formats = names(
            body.response_formats ?? body.supported_response_formats ?? body.formats,
            ['id', 'format'],
          );
          if (voices || formats) {
            value = { ...(voices ? { voices } : {}), ...(formats ? { formats } : {}) };
          }
        }
      } catch {
        value = undefined;
      }
      cache.set(modelId, { at: now(), value });
      return value;
    },
  };
}

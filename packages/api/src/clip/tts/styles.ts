import type { TtsFamily } from './registry';

export const STYLE_PRESETS = ['neutral', 'warm', 'curious', 'dramatic', 'whisper'] as const;
export type StylePreset = (typeof STYLE_PRESETS)[number];

export const isStylePreset = (value: unknown): value is StylePreset =>
  typeof value === 'string' && (STYLE_PRESETS as readonly string[]).includes(value);

/** Gemini `instructions` per preset (Persian, from the product spec). */
export const GEMINI_INSTRUCTIONS: Readonly<Record<StylePreset, string>> = {
  neutral: 'با فارسی معیار ایران، سرعت طبیعی و بدون اغراق بخوان.',
  warm: 'گرم، دوستانه و رسمی بخوان؛ اعداد را واضح ادا کن.',
  curious: 'جمله را با کنجکاوی ملایم و آهنگ طبیعی سؤال بخوان.',
  dramatic: 'با مکث کوتاه و تأکید ملایم، حس تعلیق ایجاد کن.',
  whisper: 'آهسته و در حد زمزمه بخوان، ولی کلمات واضح بمانند.',
};

/**
 * ElevenLabs audio tag per preset and model. `null` means no tag; `undefined` (a missing key)
 * means the preset is disabled for that model until the tag is verified in Persian. A missing
 * mapping is not a claim that the model cannot do it.
 */
const ELEVEN_TAGS: Readonly<Record<string, Partial<Record<StylePreset, string | null>>>> = {
  'elevenlabs/eleven-v4': {
    neutral: null,
    warm: null,
    curious: null,
    dramatic: '[dramatic]',
    whisper: '[whispers]',
  },
  'elevenlabs/eleven-v4-turbo': {
    neutral: null,
    warm: '[warm]',
    curious: '[curious]',
  },
};

/** Whether a preset is available for the model of this family. */
export function styleSupported(family: TtsFamily, modelId: string, preset: StylePreset): boolean {
  return family === 'gemini' || ELEVEN_TAGS[modelId]?.[preset] !== undefined;
}

/** Presets a model offers. */
export const stylesFor = (family: TtsFamily, modelId: string): StylePreset[] =>
  STYLE_PRESETS.filter((preset) => styleSupported(family, modelId, preset));

/** The tag prefix for an ElevenLabs preset (`''` for none). Call only when {@link styleSupported}. */
export const elevenTag = (modelId: string, preset: StylePreset): string =>
  ELEVEN_TAGS[modelId]?.[preset] ?? '';

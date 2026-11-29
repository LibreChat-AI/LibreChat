import { DEFAULT_CLIP_TONES } from 'librechat-data-provider';
import type { TClipToolsConfig, TClipTone } from 'librechat-data-provider';

/** What a chosen tone adds to a paid voice's request, resolved once from `clipTools.tones`. */
export interface ClipToneChoice {
  toneId: string;
  /** Gemini TTS `instructions` text in Persian */
  toneInstruction: string;
  /** ElevenLabs v4 audio tag, `[calm]` style; absent when the tone has none */
  toneTag?: string;
}

/** The configured tones; the built-in eleven when the config holds none (a hand-made config object). */
export const clipTones = (config: Partial<Pick<TClipToolsConfig, 'tones'>>): TClipTone[] =>
  config.tones ?? DEFAULT_CLIP_TONES;

export function findClipTone(
  config: Partial<Pick<TClipToolsConfig, 'tones'>>,
  toneId: string | undefined,
): TClipTone | undefined {
  return toneId ? clipTones(config).find((tone) => tone.id === toneId) : undefined;
}

export function toneChoice(tone: TClipTone): ClipToneChoice {
  return {
    toneId: tone.id,
    toneInstruction: tone.instruction,
    ...(tone.elevenTag ? { toneTag: tone.elevenTag } : {}),
  };
}

/** Reading speed by tone id, for the duration helper. */
export function toneSpeeds(
  config: Partial<Pick<TClipToolsConfig, 'tones'>>,
): Record<string, number> {
  return Object.fromEntries(clipTones(config).map((tone) => [tone.id, tone.speed]));
}

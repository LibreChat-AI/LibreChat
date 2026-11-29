import { DEFAULT_CLIP_TONES } from 'librechat-data-provider';

/** Spoken words per second by language (Persian about 2.2), before the tone's speed factor. */
export const WORDS_PER_SEC = { fa: 2.2, en: 2.5 } as const;
/** Seconds added after a scene's narration so speech never ends on the cut. */
export const SCENE_PAD_SEC = 0.6;

/**
 * How fast each built-in tone reads compared with a neutral voice (below 1 is slower), taken from
 * the default `clipTools.tones`. A deployment's own speeds arrive in `DurationOptions.speeds`. An
 * unknown or absent tone reads at 1, so today's estimates do not change.
 */
export const TONE_SPEED: Readonly<Record<string, number>> = Object.fromEntries(
  DEFAULT_CLIP_TONES.map((tone) => [tone.id, tone.speed]),
);

export type DurationLang = 'fa' | 'en';

export interface DurationOptions {
  lang?: DurationLang;
  tone?: string;
  /** Speed by tone id from `clipTools.tones`; the built-in table when absent */
  speeds?: Readonly<Record<string, number>>;
  /** Seconds added after the narration; `SCENE_PAD_SEC` when absent */
  padSec?: number;
}

/** The tone's speed factor; 1 for a missing or unknown tone. */
export function toneSpeedFactor(
  tone?: string,
  speeds: Readonly<Record<string, number>> = TONE_SPEED,
): number {
  return (tone && speeds[tone]) || 1;
}

/** Words in a text, counting spaces and ZWNJ as breaks only where a space stands. */
export function countWords(text: string): number {
  return text.split(/\s+/u).filter(Boolean).length;
}

/** Seconds a narration line takes to say. */
export function narrationSec(text: string, options: DurationOptions = {}): number {
  const rate = WORDS_PER_SEC[options.lang ?? 'fa'] * toneSpeedFactor(options.tone, options.speeds);
  return countWords(text) / rate;
}

/** A scene lasts its type minimum, or its narration plus a pad when that is longer (to 0.1 s). */
export function sceneDurationSec(
  narration: string | undefined,
  minSec: number,
  options: DurationOptions = {},
): number {
  const pad = options.padSec ?? SCENE_PAD_SEC;
  const spoken = narration ? narrationSec(narration, options) + pad : 0;
  return Math.round(Math.max(minSec, spoken) * 10) / 10;
}

/** Total length of scenes, each given as its minimum duration and optional narration. */
export function storyboardDurationSec(
  scenes: ReadonlyArray<{ durationSec: number; narration?: unknown }>,
  options: DurationOptions = {},
): number {
  const total = scenes.reduce(
    (sum, scene) =>
      sum +
      sceneDurationSec(
        typeof scene.narration === 'string' ? scene.narration : undefined,
        scene.durationSec,
        options,
      ),
    0,
  );
  return Math.round(total * 10) / 10;
}

/** The length line for the drafting prompt: a target when the user set one, else the model decides. */
export function durationInstruction(
  maxDurationSec: number,
  targetSec: number | undefined,
  auto: boolean,
): string {
  if (targetSec == null && auto) {
    return `Limits: at most ${maxDurationSec} seconds in total. The user set no length: choose it from the depth of the topic (a simple topic is short, a rich one longer) without padding or rushing. A scene lasts its narration time plus 0.6 s, never less than its type needs.`;
  }
  const target = Math.min(targetSec ?? 30, maxDurationSec);
  return `Limits: total duration at most ${maxDurationSec} seconds; aim for about ${target} seconds.`;
}

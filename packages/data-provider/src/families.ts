/**
 * A GPT point release (`gpt-6.1-sol`) that has no entry of its own inherits its
 * family's (`gpt-6-sol`) context window, pricing and reasoning options, and on
 * the native OpenAI endpoint its Responses routing, so a release works the day a
 * provider ships it. An explicit entry for the release always takes precedence.
 */
const GPT_POINT_RELEASE = /(^|[^a-z0-9])(gpt-\d+)\.\d+(?=-)/i;

/** `gpt-6.1-sol-2026-10-01` → `gpt-6-sol-2026-10-01`; undefined when `model` is not a point release. */
export function gptPointReleaseFamily(model: string): string | undefined {
  if (!GPT_POINT_RELEASE.test(model)) {
    return undefined;
  }
  return model.replace(GPT_POINT_RELEASE, '$1$2');
}

/**
 * A vendor variant (`gpt-daybreak-blue-6-sol`) names a base release
 * (`gpt-6-sol`) after a run of words of its own. It resolves to that release
 * only when nothing matches the variant itself.
 */
const GPT_VARIANT = /(^|[^a-z0-9])(gpt-)(?:[a-z]+-)+(\d+(?:\.\d+)?-[a-z])/i;

/** `gpt-daybreak-blue-5.6-sol` → `gpt-5.6-sol`; undefined when `model` is not a variant. */
export function gptVariantBase(model: string): string | undefined {
  if (!GPT_VARIANT.test(model)) {
    return undefined;
  }
  return model.replace(GPT_VARIANT, '$1$2$3');
}

export type Gpt6Tier = 'astra' | 'sol' | 'terra' | 'luna';

const GPT6_TIERS: Record<string, Gpt6Tier> = {
  astra: 'astra',
  sol: 'sol',
  terra: 'terra',
  luna: 'luna',
};
const GPT6_TIER = /^gpt-6(?:\.\d+)?-(astra|sol|terra|luna)(?=-|$)/i;

/** The GPT-6 tier of `model`, including point releases and snapshots (`gpt-6.1-sol-2026-10-01` → `sol`). */
export function gpt6Tier(model?: string | null): Gpt6Tier | undefined {
  const tier = GPT6_TIER.exec(model ?? '')?.[1];
  return tier == null ? undefined : GPT6_TIERS[tier.toLowerCase()];
}

/** The release key without its snapshot suffix. */
export function gpt6Release(model?: string | null): string | undefined {
  return GPT6_TIER.exec(model ?? '')?.[0];
}

/** Releases that cannot turn reasoning off: effort `none` and sampling controls are invalid on both APIs. */
const ALWAYS_REASONING = new Set(['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.3-astra']);

export function alwaysReasons(model?: string | null): boolean {
  return ALWAYS_REASONING.has(gpt6Release(model)?.toLowerCase() ?? '');
}

/** GPT-6.3 Astra runs in standard reasoning mode only. */
export function supportsProMode(model?: string | null): boolean {
  return gpt6Release(model)?.toLowerCase() !== 'gpt-6.3-astra';
}

/**
 * Daybreak Red releases: Responses only, with an access program on every request.
 * Exact ids, because each release needs its own approval from OpenAI.
 * https://developers.openai.com/api/docs/guides/daybreak
 */
const GPT6_CYBER = new Set(['gpt-6-cyber', 'gpt-6.2-cyber']);

export function isGpt6Cyber(model?: string | null): boolean {
  return GPT6_CYBER.has(model ?? '');
}

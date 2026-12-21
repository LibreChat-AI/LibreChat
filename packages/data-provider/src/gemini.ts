export const GEMINI_HYDROGEN_CONTEXT_TOKENS = 1_048_576;
export const GEMINI_HYDROGEN_OUTPUT_TOKENS = 65_536;

const foreground = {
  context: GEMINI_HYDROGEN_CONTEXT_TOKENS,
  output: GEMINI_HYDROGEN_OUTPUT_TOKENS,
} as const;

/** Native models that reserve a foreground segment inside a unified context window. */
export function getGeminiForegroundLimits(model?: string | null) {
  return isGeminiHelium(model) || isGeminiHydrogen(model) || isGeminiNeon(model)
    ? foreground
    : undefined;
}

export function isGeminiHelium(model?: string | null): boolean {
  const id = model?.toLowerCase().split('/').pop() ?? '';
  return id === 'gemini-helium' || id.startsWith('gemini-helium-');
}

export function supportsGoogleThinkingLevel(model: string): boolean {
  return isGeminiHelium(model) || /gemini-(?:[3-9]|\d{2,})|gemma-(?:[4-9]|\d{2,})/i.test(model);
}

/** Match native and provider-prefixed IDs, including versioned Hydrogen aliases. */
export function isGeminiHydrogen(model?: string | null): boolean {
  const id = model?.toLowerCase().split('/').pop() ?? '';
  return id === 'gemini-4-hydrogen' || id.startsWith('gemini-4-hydrogen-');
}

/** Match native and provider-prefixed IDs, including versioned Neon aliases. */
export function isGeminiNeon(model?: string | null): boolean {
  const id = model?.toLowerCase().split('/').pop() ?? '';
  return id === 'gemini-4-neon' || id.startsWith('gemini-4-neon-');
}

/** Match native and provider-prefixed IDs, including versioned Argon aliases. */
export function isGeminiArgon(model?: string | null): boolean {
  const id = model?.toLowerCase().split('/').pop() ?? '';
  return id === 'gemini-4-argon' || id.startsWith('gemini-4-argon-');
}

/** Match native and provider-prefixed IDs, including versioned Carbon aliases. */
export function isGeminiCarbon(model?: string | null): boolean {
  const id = model?.toLowerCase().split('/').pop() ?? '';
  return id === 'gemini-4-carbon' || id.startsWith('gemini-4-carbon-');
}

/**
 * Gemini models that accept the `xhigh` thinking level. They reject
 * `thinkingBudget` with HTTP 400 and run with fixed sampling, so the thinking budget
 * and sampling controls are hidden for them.
 */
export function supportsGeminiXHighThinking(model?: string | null): boolean {
  return isGeminiHelium(model) || isGeminiHydrogen(model) || isGeminiNeon(model);
}

/** Hydrogen and Helium standard USD per million tokens; output includes thinking. Omit location for Developer API. */
export function getGeminiHydrogenRates(location?: string) {
  if (location && location !== 'global') {
    return { prompt: 1.65, completion: 8.25, read: 0.0825 };
  }
  return { prompt: 1.5, completion: 7.5, read: 0.075 };
}

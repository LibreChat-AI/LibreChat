import type { TClipWizardScriptLimits } from 'librechat-data-provider';

/** Spoken words per second, from the validator's 13 (fa) and 15 (en) characters per second. */
const WORDS_PER_SEC = { fa: 2.2, en: 2.5 } as const;
/** A part is cut to this share of the limit; scenes add pauses and the model may add a hook. */
const PART_SHARE = 0.85;
/** Share of the script's words that must come back in the narration for it to count as kept. */
export const SCRIPT_KEEP_RATIO = 0.75;

const ARABIC_SCRIPT = /[\u0600-\u06FF]/;
const DIGITS: Record<string, string> = {};
for (let i = 0; i < 10; i++) {
  DIGITS[String.fromCharCode(0x06f0 + i)] = String(i);
  DIGITS[String.fromCharCode(0x0660 + i)] = String(i);
}

export type ScriptLang = 'fa' | 'en';

export const scriptLang = (text: string): ScriptLang => (ARABIC_SCRIPT.test(text) ? 'fa' : 'en');

/** Lowercase words without vowel marks, ZWNJ, kashida or Arabic letter variants; digits as 0-9. */
export function scriptWords(text: string): string[] {
  return text
    .replace(/[\u064B-\u065F\u0670\u200C\u200D\u0640]/g, '')
    .replace(/[\u06F0-\u06F9\u0660-\u0669]/g, (d) => DIGITS[d] ?? d)
    .replace(/ي/g, 'ی')
    .replace(/ك/g, 'ک')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

/** Seconds the script takes to speak, from its word count. */
export function estimateScriptSec(text: string, lang: ScriptLang = scriptLang(text)): number {
  return Math.ceil(scriptWords(text).length / WORDS_PER_SEC[lang]);
}

function sentences(paragraph: string): string[] {
  return paragraph.split(/(?<=[.!?؟…])\s+/u).filter((s) => s.trim());
}

/**
 * Cuts the script into parts that each fit the limit, at paragraph ends, else sentence ends.
 * The text is only cut, never changed, so the parts joined with newlines hold every word.
 */
export function splitScript(text: string, maxDurationSec: number, lang?: ScriptLang): string[] {
  const language = lang ?? scriptLang(text);
  const budget = Math.max(1, Math.floor(maxDurationSec * PART_SHARE));
  const units = text
    .split(/\n+/)
    .map((line) => line.trim())
    .filter(Boolean)
    .flatMap((line) => (estimateScriptSec(line, language) > budget ? sentences(line) : [line]));
  const parts: string[] = [];
  let current: string[] = [];
  let used = 0;
  for (const unit of units) {
    const sec = estimateScriptSec(unit, language);
    if (current.length && used + sec > budget) {
      parts.push(current.join('\n'));
      current = [];
      used = 0;
    }
    current.push(unit);
    used += sec;
  }
  if (current.length) {
    parts.push(current.join('\n'));
  }
  return parts;
}

/** What the draft needs to know about a script: its text to use and the limits it is over. */
export type ScriptPlan =
  | { ok: true; text: string; estimatedSec: number; part?: { index: number; of: number } }
  | { ok: false; reason: 'too_long'; limits: TClipWizardScriptLimits }
  | { ok: false; reason: 'bad_part' };

/** The script (or the chosen part of it) to draft, or the limits when it is over and no part is chosen. */
export function planScript(text: string, maxDurationSec: number, part?: number): ScriptPlan {
  const lang = scriptLang(text);
  const estimatedSec = estimateScriptSec(text, lang);
  if (estimatedSec <= maxDurationSec) {
    return part != null && part !== 1
      ? { ok: false, reason: 'bad_part' }
      : { ok: true, text, estimatedSec };
  }
  const parts = splitScript(text, maxDurationSec, lang);
  if (part == null) {
    return {
      ok: false,
      reason: 'too_long',
      limits: { estimatedSec, maxDurationSec, parts: parts.length },
    };
  }
  const chosen = parts[part - 1];
  return chosen
    ? {
        ok: true,
        text: chosen,
        estimatedSec: estimateScriptSec(chosen, lang),
        part: { index: part, of: parts.length },
      }
    : { ok: false, reason: 'bad_part' };
}

/**
 * Output tokens a storyboard of this script may need: the narration repeats the text (Persian is
 * about one token per 1.2 characters in JSON) plus scene fields. Never below `floor`, never above `cap`.
 */
export function scriptOutputTokens(text: string, floor: number, cap: number): number {
  return Math.max(floor, Math.min(cap, Math.ceil(text.length * 1.2) + 2500));
}

/** Share of the script's words (with repeats) that appear in the narration, 0 to 1. */
export function scriptKept(script: string, narration: string): number {
  const words = scriptWords(script);
  if (!words.length) {
    return 1;
  }
  const have = new Set(scriptWords(narration));
  return words.filter((word) => have.has(word)).length / words.length;
}

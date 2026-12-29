import type { ProtectionFinding } from './types';
import { isBuiltInRule } from './detectors/pattern';

/** Words that start with a vowel letter but not with a vowel sound, such as "user" and "URL". */
const consonantSound = /^(?:us(?:a|e|ual)|uti|uni(?![dmn])|u(?:uid|rl|ri)\b|ukr|eu|on(?:e\b|ce))/i;

/** A rule's label with its article, for a sentence such as "contains an email address". */
export function withArticle(label: string): string {
  const an = /^[aeiou]/i.test(label) && !/^U[A-Z]/.test(label) && !consonantSound.test(label);
  return an ? `an ${label}` : `a ${label}`;
}

/** Stands for text that `redact` had to replace and could not. */
export const UNPROTECTED = {
  ruleId: 'private-text',
  label: 'private value that could not be protected',
} as const;

/** What a refusal found, for a client that says it in the reader's language. */
export interface FoundRule {
  /** The id of a built-in pattern, or that of `UNPROTECTED`. */
  readonly rule?: string;
  /** The name an operator gave a custom pattern. */
  readonly label?: string;
}

export function foundRule({
  ruleId,
  label,
}: Pick<ProtectionFinding, 'ruleId' | 'label'>): FoundRule {
  const known = label === UNPROTECTED.label || isBuiltInRule({ ruleId, label });
  return known ? { rule: ruleId } : { label };
}

/** Words that start with a vowel letter but not with a vowel sound, such as "user" and "URL". */
const consonantSound = /^(?:us(?:a|e|ual)|uti|uni(?![dmn])|u(?:uid|rl|ri)\b|ukr|eu|on(?:e\b|ce))/i;

/** A rule's label with its article, for a sentence such as "contains an email address". */
export function withArticle(label: string): string {
  const an = /^[aeiou]/i.test(label) && !/^U[A-Z]/.test(label) && !consonantSound.test(label);
  return an ? `an ${label}` : `a ${label}`;
}

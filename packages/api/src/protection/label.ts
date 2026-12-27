/** A rule's label with its article, for a sentence such as "contains an email address". */
export function withArticle(label: string): string {
  return /^(?!(?:US|UK|EU)\b|uni)[aeiou]/i.test(label) ? `an ${label}` : `a ${label}`;
}

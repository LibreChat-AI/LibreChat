/**
 * Escapes special regex characters in a string.
 */
export function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Matches a stored URL whatever query it was saved with, such as an older signed one. The end is a
 * lookahead because MongoDB cannot bound an index scan for a pattern with an alternation.
 */
export function matchStoredURL(url: string): RegExp {
  return new RegExp(`^${escapeRegExp(url)}(?![^?#])`);
}

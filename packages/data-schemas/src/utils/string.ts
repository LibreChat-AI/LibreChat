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

/** Chat lists are sorted by an index that holds the title, and Amazon DocumentDB takes 2048 bytes. */
const MAX_TITLE_BYTES = 1900;
/** No character takes more bytes for each unit of its length. */
const MAX_UNIT_BYTES = 3;

/** The beginning of a chat title that fits into every database, cut between characters. */
export function limitTitle(title: string): string {
  if (title.length * MAX_UNIT_BYTES <= MAX_TITLE_BYTES) return title;
  let bytes = 0;
  let end = 0;
  for (const character of title) {
    bytes += Buffer.byteLength(character);
    if (bytes > MAX_TITLE_BYTES) return title.slice(0, end);
    end += character.length;
  }
  return title;
}

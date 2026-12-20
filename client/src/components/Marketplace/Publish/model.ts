export type Visibility = 'private' | 'shared' | 'tenant';
export type Finding = { path: string; rule: string };

const MAX_TAGS = 10;
const MAX_TAG = 32;

/** Splits the tags field on commas; the second value says whether the server would refuse it. */
export function parseTags(raw: string): { tags: string[]; invalid: boolean } {
  const tags = raw
    .split(',')
    .map((tag) => tag.trim())
    .filter(Boolean);
  return { tags, invalid: tags.length > MAX_TAGS || tags.some((tag) => tag.length > MAX_TAG) };
}

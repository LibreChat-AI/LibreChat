const RESERVED = new Set([
  'new',
  'mine',
  'admin',
  'review',
  'promoted',
  'official',
  'settings',
  'marketplace',
  'librechat',
  'anthropic',
  'api',
  'l',
]);

const SLUG_MAX = 80;

/** Lowercase ASCII words joined by hyphens; an empty result falls back to the kind. */
export function slugify(name: string, fallback: string): string {
  const slug = name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, SLUG_MAX)
    .replace(/-+$/, '');
  return slug || fallback;
}

export function isReservedSlug(slug: string): boolean {
  return RESERVED.has(slug);
}

/** Words that would pass a listing off as the platform's own wherever they appear in its name. */
const PLATFORM = new Set(['official', 'librechat', 'anthropic']);

/**
 * Whether a card name is reserved: its slug is a reserved word (a route or the platform), or one
 * of its words claims the platform. Checked on the final name of every version, not only the first slug.
 */
export function isReservedName(name: string): boolean {
  const slug = slugify(name, '');
  return RESERVED.has(slug) || slug.split('-').some((word) => PLATFORM.has(word));
}

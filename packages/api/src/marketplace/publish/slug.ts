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

import { logger } from '@librechat/data-schemas';
import { APP_PAGE_ROOTS } from 'librechat-data-provider';

/**
 * Gets the base path from the DOMAIN_CLIENT environment variable.
 * This is useful for constructing URLs when LibreChat is served from a subdirectory.
 * @returns {string} The base path (e.g., '/librechat' or '')
 */
export function getBasePath(): string {
  if (!process.env.DOMAIN_CLIENT) {
    return '';
  }

  try {
    const clientUrl = new URL(process.env.DOMAIN_CLIENT);
    // Keep consistent with the logic in api/server/index.js
    const baseHref = clientUrl.pathname.endsWith('/')
      ? clientUrl.pathname.slice(0, -1) // Remove trailing slash for path construction
      : clientUrl.pathname;

    return baseHref === '/' ? '' : baseHref;
  } catch (error) {
    logger.warn('Error parsing DOMAIN_CLIENT for base path:', error);
    return '';
  }
}

/**
 * First path segments the app owns at its own root. A deployment path that starts with one of
 * them is indistinguishable from an app URL, so already-prefixed URLs are mistaken for
 * unprefixed ones (or the reverse) and requests land on the wrong route.
 */
const RESERVED_BASE_SEGMENTS = new Set([
  // server routes and static mounts
  'api',
  'oauth',
  'metrics',
  'health',
  'livez',
  'images',
  'assets',
  'fonts',
  'index.html',
  // client router pages
  ...APP_PAGE_ROOTS,
  'error',
  'success',
]);

/**
 * Plain URL-safe characters only. Anything else (`%`, `&`, `$`, quotes, spaces, `//`) either
 * changes meaning between the HTML `<base href>`, the proxy, and the router, or needs escaping
 * to be embedded in the page safely.
 */
const BASE_SEGMENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._~-]*$/;

/**
 * Explains why a `DOMAIN_CLIENT` path cannot be used as the app's deployment path, or returns
 * `null` when it can. The root path is always valid.
 * @param pathname - The pathname of `DOMAIN_CLIENT`, e.g. `/librechat/`.
 */
export function getBasePathError(pathname: string): string | null {
  const trimmed = pathname.endsWith('/') ? pathname.slice(0, -1) : pathname;
  if (trimmed === '') {
    return null;
  }
  const segments = trimmed.slice(1).split('/');
  const invalid = segments.find((segment) => !BASE_SEGMENT_PATTERN.test(segment));
  if (invalid !== undefined) {
    return `segment "${invalid}" must start with a letter or digit and contain only letters, digits, ".", "_", "~" and "-"`;
  }
  if (RESERVED_BASE_SEGMENTS.has(segments[0].toLowerCase())) {
    return `"${segments[0]}" is a route the app serves itself`;
  }
  return null;
}

/**
 * The `<base href>` value for the served `index.html`: `/` at the root, otherwise the
 * deployment path from `DOMAIN_CLIENT` with a trailing slash (e.g. `/librechat/`).
 * Throws when the path would break URL handling, so a bad value fails at startup instead of
 * producing a page whose assets and API calls 404.
 */
export function getBaseHref(domainClient: string | undefined = process.env.DOMAIN_CLIENT): string {
  if (!domainClient) {
    return '/';
  }
  const { pathname } = new URL(domainClient);
  const error = getBasePathError(pathname);
  if (error) {
    throw new Error(`Invalid DOMAIN_CLIENT path "${pathname}": ${error}`);
  }
  return pathname.endsWith('/') ? pathname : `${pathname}/`;
}

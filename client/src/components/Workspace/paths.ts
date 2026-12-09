/** The full pages that are not sidebar sections of their own. They live under `/workspace`
 *  with the sections and stay pages in either sidebar presentation. Their old addresses
 *  (`/insights`, `/automations`, `/agents`) redirect here. */
export const INSIGHTS_PATH = '/workspace/insights';
export const ACTIVITY_PATH = '/workspace/automations/activity';
export const MARKETPLACE_PATH = '/workspace/marketplace';
export const MARKETPLACE_REVIEW_PATH = `${MARKETPLACE_PATH}/review`;
/** The address Marketplace v2 had before it took over `MARKETPLACE_PATH`; it redirects. */
export const MARKETPLACE_LEGACY_PATH = `${MARKETPLACE_PATH}/v2`;

/** Whether a pathname is the page at `path` or one beneath it. */
export function isPagePath(pathname: string, path: string): boolean {
  return pathname === path || pathname.startsWith(`${path}/`);
}

/** The automations page with a query, such as `schedule=` for its schedule editor. */
export function activityHref(query = ''): string {
  return query ? `${ACTIVITY_PATH}?${query}` : ACTIVITY_PATH;
}

/** A marketplace category page, or the curated top picks without one. */
export function marketplacePath(category?: string): string {
  return category ? `${MARKETPLACE_PATH}/${encodeURIComponent(category)}` : MARKETPLACE_PATH;
}

/** The detail page of one Marketplace v2 listing. */
export function listingPath(slug: string): string {
  return `${MARKETPLACE_PATH}/l/${encodeURIComponent(slug)}`;
}

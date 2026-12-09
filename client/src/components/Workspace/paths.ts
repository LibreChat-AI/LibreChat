/** The full pages that are not sidebar sections of their own. They live under `/workspace`
 *  with the sections and stay pages in either sidebar presentation. Their old addresses
 *  (`/insights`, `/automations`, `/agents`) redirect here. */
export const INSIGHTS_PATH = '/workspace/insights';
export const ACTIVITY_PATH = '/workspace/automations/activity';
export const MARKETPLACE_PATH = '/workspace/marketplace';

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

import { matchPath } from 'react-router-dom';

const matchesRouteStart = (pathname: string, pattern: string) =>
  matchPath({ path: pattern, end: false }, pathname) != null;

export const isArtifactRoute = (pathname: string) =>
  matchesRouteStart(pathname, '/c/*') || matchesRouteStart(pathname, '/share/*');

/** Routes that take the whole content area and hide the side panel; the value is the id of the
 * sidebar link that stays active while one is open. */
const FULL_PAGE_ROUTES = [
  ['/insights', 'insights'],
  ['/users', 'users'],
  ['/web-search-domains', 'tspi-web-domains'],
] as const;

export type FullPageRouteId = (typeof FULL_PAGE_ROUTES)[number][1];

export const FULL_PAGE_LINK_IDS: ReadonlySet<string> = new Set(
  FULL_PAGE_ROUTES.map(([, id]) => id),
);

export const fullPageRouteId = (pathname: string): FullPageRouteId | undefined =>
  FULL_PAGE_ROUTES.find(([prefix]) => pathname.startsWith(prefix))?.[1];

export const isFullPageRoute = (pathname: string) => fullPageRouteId(pathname) != null;

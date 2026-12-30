import {
  PermissionBits,
  Permissions,
  PermissionTypes,
  AGENT_ABILITIES,
  isMarketplaceEnabled,
  getMarketplaceConfig,
} from 'librechat-data-provider';
import type {
  AgentAbility,
  AgentSortOption,
  TMarketplaceConfigInput,
} from 'librechat-data-provider';
import type { ListingBrowseMethods } from '@librechat/data-schemas';
import type { MarketplaceRequest } from '~/marketplace/http';
import type { ListingReadDeps } from '~/marketplace/read';
import { checkAccess } from '~/middleware/access';

/**
 * The marketplace list's sort modes, in the order the picker offers them. The
 * allowlist lives here rather than in the route handler so the query contract has one
 * definition beside `AgentSortOption` and the data-schemas implementation it drives.
 */
export const AGENT_SORT_OPTIONS: readonly AgentSortOption[] = [
  'newest',
  'oldest',
  'popular',
  'author',
];

const SORT_OPTIONS = new Set<string>(AGENT_SORT_OPTIONS);

const isAgentSortOption = (value: string): value is AgentSortOption => SORT_OPTIONS.has(value);

/** Raw `?sort=` / `?mine=` values as Express hands them over. */
export interface MarketplaceListQuery {
  summary?: string | string[];
  ability?: string;
  unlisted?: string;
  shared?: string;
  category?: string;
  search?: string;
  sort?: string | string[];
  mine?: string | string[];
}

export interface MarketplaceListSelection {
  /**
   * The requested mode, or `undefined` for a missing, repeated or unknown one. Undefined
   * is not the same as `'newest'`: `GET /api/agents` also serves the agent selector, the
   * mention menu and the schedule pickers, which ask for no mode and have always been
   * answered in most-recently-edited order. Leaving it undefined keeps that order theirs
   * and makes the marketplace request its creation order explicitly.
   */
  sort?: AgentSortOption | 'name' | 'earliest';
  /** True only for `?mine=1`. */
  mineOnly: boolean;
  summary: boolean;
  unlisted: boolean;
  shared: boolean;
  ability?: AgentAbility;
}

/**
 * Normalizes the marketplace list query. An unknown sort mode is not an error: the
 * marketplace is a browsing surface, and a stale link or a client from another version
 * should still list agents, so it falls back to the endpoint's own order instead of
 * 400-ing.
 */
export function resolveMarketplaceListQuery(query: MarketplaceListQuery): MarketplaceListSelection {
  const { sort, mine } = query;
  const summary = query.summary === '1';
  if ([query.category, query.search].some((value) => value != null && typeof value !== 'string')) {
    throw new InvalidListFilter();
  }
  let order: MarketplaceListSelection['sort'] =
    typeof sort === 'string' && isAgentSortOption(sort) ? sort : undefined;
  if (summary && sort === 'name') order = 'name';
  if (summary && sort === 'oldest') order = 'earliest';
  return {
    sort: order,
    mineOnly: mine === '1',
    summary,
    unlisted: summary && query.unlisted === '1',
    shared: summary && mine !== '1' && query.shared === '1',
    ability: summary ? AGENT_ABILITIES.find((kind) => kind === query.ability) : undefined,
  };
}

/**
 * What `?mine=1` adds to the list filter: a plain author match, narrowing the
 * ACL-resolved set rather than replacing it. Returned as a filter fragment so the route
 * handler merges a contribution instead of deciding what the filter should say.
 */
export function marketplaceMineFilter(
  selection: MarketplaceListSelection,
  callerId: string,
): { author?: string; 'marketplace.listingId'?: null } {
  if (!selection.mineOnly) return {};
  // Installed copies belong to the viewer even when someone else published the listing.
  return { author: callerId, ...(selection.unlisted && { 'marketplace.listingId': null }) };
}

class InvalidListFilter extends Error {}

export function agentListOptions(
  selection: MarketplaceListSelection,
  viewerId: string,
  permission: number,
): {
  skipSkills: boolean;
  fields: { summary: boolean; ability?: AgentAbility; sharedFrom?: string };
} {
  if (permission < 1) throw new InvalidListFilter();
  return {
    skipSkills: selection.summary || (permission & PermissionBits.EDIT) !== 0,
    fields: {
      summary: selection.summary,
      ability: selection.ability,
      sharedFrom: selection.shared ? viewerId : undefined,
    },
  };
}

type ExclusionDeps = Pick<
  ListingReadDeps,
  'getRoleByName' | 'getUserPrincipals' | 'getInstalledListingIds'
> &
  Pick<ListingBrowseMethods, 'getRepresentedAgents'>;

export async function representedAgents(
  req: MarketplaceRequest,
  selection: MarketplaceListSelection,
  config: Promise<{ config?: { marketplace?: TMarketplaceConfigInput } }>,
  deps: ExclusionDeps,
): Promise<string[] | undefined> {
  if (!selection.unlisted) return;
  const user = req.user;
  const settings = (await config)?.config;
  if (
    !user ||
    !isMarketplaceEnabled(settings) ||
    !(await checkAccess({
      req,
      user,
      permissionType: PermissionTypes.MARKETPLACE,
      permissions: [Permissions.USE],
      getRoleByName: deps.getRoleByName,
    }))
  )
    return;
  const principals = await deps.getUserPrincipals({
    userId: user.id,
    role: user.role,
    idOnTheSource: user.idOnTheSource,
  });
  return deps.getRepresentedAgents(
    principals.map(({ principalType, principalId }) => ({
      principalType,
      principalId: principalId?.toString(),
    })),
    user.id,
    selection.mineOnly,
    getMarketplaceConfig(settings?.marketplace).browse.maxSharedIds,
    deps.getInstalledListingIds,
  );
}

export interface MarketplaceListErrorResponse {
  status: 409 | 400;
  body: { error: 'cursor_ordering_mismatch' | 'invalid_filter' };
}

export const AGENT_SORT_CURSOR_ERROR_CODE = 'AGENT_SORT_CURSOR_INVALID';

/**
 * Maps the database cursor contract failure to the marketplace HTTP response. Keeping
 * this translation here leaves the legacy CJS controller as route wiring only.
 */
export function mapMarketplaceListError(error: unknown): MarketplaceListErrorResponse | undefined {
  if (error instanceof InvalidListFilter) return { status: 400, body: { error: 'invalid_filter' } };
  const code =
    error instanceof Error && 'code' in error
      ? (error as Error & { code?: unknown }).code
      : undefined;
  return code === AGENT_SORT_CURSOR_ERROR_CODE
    ? { status: 409, body: { error: 'cursor_ordering_mismatch' } }
    : undefined;
}

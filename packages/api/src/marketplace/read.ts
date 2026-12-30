import { logger, SystemCapabilities } from '@librechat/data-schemas';
import {
  Permissions,
  isListingKind,
  LISTING_SORTS,
  PermissionTypes,
  ListingErrorCodes,
  getMarketplaceConfig,
} from 'librechat-data-provider';
import type {
  IRole,
  ListingRow,
  InstalledRef,
  ListingBrowseMethods,
  BrowseListingsParams,
  ListingViewer,
  ListingDetailRecord,
  BrowseListingsResult,
} from '@librechat/data-schemas';
import type {
  ListingSort,
  TListingPage,
  TListingDetail,
  TListingSummary,
  TPromotedListings,
} from 'librechat-data-provider';
import type { Request, Response } from 'express';
import type { CapabilityUser, HasCapabilityFn } from '~/middleware/capabilities';
import type { ResolvedPrincipal } from '~/types/principal';
import type { InstallerRegistry } from './install/types';
import type { MarketplaceRequest } from './http';
import { capabilityStore } from '~/middleware/capabilities';
import { normalizeLimit, queryString } from '~/utils/query';
import { hasManageAgentsCapability } from '~/agents/access';
import { getSafeErrorMetadata } from '~/utils/errors';
import { checkAccess } from '~/middleware/access';
import { sendFailure } from './http';

/** Anything that prints as an id, so a driver id type fits without being named here. */
interface Ref {
  toString(): string;
}

type DetailVersion = NonNullable<ListingDetailRecord['version']>;

/** The detail record as the read handlers use it: ids are anything that prints as one. */
export interface ListingDetailView {
  listing: ListingRow;
  version:
    | (Omit<DetailVersion, '_id' | 'requires'> & {
        _id: Ref;
        requires?: Array<{ listingId: Ref; minVersion: number }>;
      })
    | null;
  versions: ListingDetailRecord['versions'];
  removal?: ListingDetailRecord['removal'];
  unlistedByModerator?: boolean;
}

export interface ListingReadDeps {
  browseListings: (params: BrowseListingsParams) => Promise<BrowseListingsResult>;
  getPromotedListings: (options?: { max?: number }) => Promise<ListingRow[]>;
  getListingDetail: (
    slug: string,
    viewer: ListingViewer,
    options?: { maxVersions?: number },
  ) => Promise<{ ok: true; value: ListingDetailView } | { ok: false; error: { code: string } }>;
  getListingAuthors: (ownerIds: ReadonlyArray<string>) => Promise<Map<string, { name?: string }>>;
  getInstalledListingIds: (userId: string, listingIds: string[]) => Promise<InstalledRef[]>;
  installers: InstallerRegistry;
  getUserPrincipals: (params: {
    userId: string;
    role?: string | null;
    idOnTheSource?: string | null;
  }) => Promise<ResolvedPrincipal[]>;
  hasCapability: HasCapabilityFn;
  getRoleByName: (roleName: string, fieldsToSelect?: string | string[]) => Promise<IRole | null>;
  getListedAgentIds: ListingBrowseMethods['getListedAgentIds'];
}

/** The browse limits of the request's resolved marketplace config. */
const browseConfig = (req: MarketplaceRequest) =>
  getMarketplaceConfig(req.config?.config?.marketplace).browse;

const iso = (date?: Date | string): string | undefined =>
  date ? new Date(date).toISOString() : undefined;

/**
 * The listings among `refs` whose copy still exists. A deleted copy leaves its row active, so
 * the install status endpoint reports it as not installed; browse checks the page's installed
 * rows the same way, in parallel.
 */
async function presentIds(
  deps: ListingReadDeps,
  refs: InstalledRef[],
  userId: string,
): Promise<Set<string>> {
  if (refs.length === 0) {
    return new Set();
  }
  const groups = new Map<string, InstalledRef[]>();
  for (const ref of refs) {
    const list = groups.get(ref.targetType);
    if (list) {
      list.push(ref);
    } else {
      groups.set(ref.targetType, [ref]);
    }
  }
  const present = await Promise.all(
    [...groups].map(async ([type, group]): Promise<InstalledRef[]> => {
      const installer = deps.installers.forResource(type);
      if (!installer) {
        return group;
      }
      if (installer.existing) {
        const found = await installer.existing(
          group.map((ref) => ref.targetId),
          userId,
          group.map((ref) => ref.listingId),
        );
        return group.filter((ref) => found.has(ref.targetId));
      }
      const flags = await Promise.all(
        group.map((ref) =>
          installer.exists({ targetId: ref.targetId, userId, listingId: ref.listingId }),
        ),
      );
      return group.filter((_, i) => flags[i]);
    }),
  );
  return new Set(present.flat().map((ref) => ref.listingId));
}

/**
 * Maps rows to the response shape. The source resource, the materialized server and search
 * tokens are never selected, so none of them can reach a response. The viewer's `installed` flag
 * comes from one batched read, started beside the author read.
 */
async function toSummaries(
  deps: ListingReadDeps,
  rows: ListingRow[],
  viewerId: string,
  agentsOf?: (copies: Promise<InstalledRef[]>) => Promise<Map<string, string[]> | null>,
): Promise<TListingSummary[]> {
  if (rows.length === 0) {
    return [];
  }
  const copies = deps.getInstalledListingIds(
    viewerId,
    rows.map((row) => row._id.toString()),
  );
  const [authors, installed, agents] = await Promise.all([
    deps.getListingAuthors(rows.map((row) => row.ownerId)),
    copies.then((refs) => presentIds(deps, refs, viewerId)),
    agentsOf?.(copies),
  ]);
  return rows.map((row) => {
    const owner = row.ownerId.toString();
    const author = authors.get(owner);
    const agentIds = agents?.get(row._id.toString());
    return {
      id: row._id.toString(),
      kind: row.kind,
      slug: row.slug,
      state: row.state,
      visibility: row.visibility,
      card: row.card,
      author: author ? { name: author.name } : null,
      installs: row.stats?.installs ?? 0,
      ...(row.latestVersion !== undefined && { version: row.latestVersion }),
      promoted: row.promoted === true,
      mine: owner === viewerId,
      installed: installed.has(row._id.toString()),
      ...(agentIds?.length && { agentIds }),
      ...(row.publishedAt && { publishedAt: iso(row.publishedAt) }),
      ...(row.updatedAt && { updatedAt: iso(row.updatedAt) }),
    };
  });
}

function toDetail(record: ListingDetailView, listing: TListingSummary): TListingDetail {
  const { version, versions, removal, unlistedByModerator } = record;
  return {
    listing,
    ...(unlistedByModerator === true && { unlistedByModerator }),
    /** A removed listing is readable only by its owner and moderators, who may both know why. */
    ...(removal && {
      removal: {
        ...(removal.at && { at: iso(removal.at) }),
        ...(removal.reason && { reason: removal.reason }),
      },
    }),
    version: version && {
      id: version._id.toString(),
      version: version.version,
      createdAt: iso(version.createdAt),
      changelog: version.changelog,
      payload: version.payload,
      capabilities: version.capabilities,
      requires: (version.requires ?? []).map((entry) => ({
        listingId: entry.listingId.toString(),
        minVersion: entry.minVersion,
      })),
      ...(version.approvedTools && { approvedTools: version.approvedTools }),
    },
    versions: versions.map((entry) => ({
      version: entry.version,
      createdAt: iso(entry.createdAt),
      changelog: entry.changelog,
    })),
  };
}

const flag = (value: unknown): boolean => queryString(value as string) === 'true';

/** Read handlers: browse, detail by slug and the promoted rail. */
export function createListingReadHandlers(deps: ListingReadDeps) {
  const fail = (res: Response, error: unknown, route: string): void => {
    logger.error(`[marketplace] ${route} failed`, getSafeErrorMetadata(error));
    res.status(500).json({ message: 'Server error' });
  };

  const principalsOf = async (
    req: MarketplaceRequest,
  ): Promise<BrowseListingsParams['principals']> => {
    const user = req.user as CapabilityUser;
    const cache = capabilityStore.getStore()?.principals;
    const key = `${user.id}:${user.role}:${user.tenantId ?? ''}`;
    const found =
      cache?.get(key) ??
      (await deps.getUserPrincipals({
        userId: user.id,
        role: user.role,
        idOnTheSource: user.idOnTheSource,
      }));
    cache?.set(key, found);
    return found.map(({ principalType, principalId }) => ({
      principalType,
      principalId: principalId == null ? undefined : String(principalId),
    }));
  };

  /** Names an agent only to a viewer whose own agent list holds it. */
  const agentsOf =
    (req: MarketplaceRequest, principals: BrowseListingsParams['principals'], rows: ListingRow[]) =>
    async (copies: Promise<InstalledRef[]>) => {
      const user = req.user as CapabilityUser;
      const ids = rows
        .filter((row) => row.kind === 'agent' && row.state === 'published')
        .map((row) => row._id);
      const permission = { permissionType: PermissionTypes.AGENTS, permissions: [Permissions.USE] };
      const { getRoleByName } = deps;
      if (ids.length === 0 || !(await checkAccess({ req, user, ...permission, getRoleByName }))) {
        return null;
      }
      const manages = await hasManageAgentsCapability(user, deps);
      return deps.getListedAgentIds(ids, copies, manages ? null : principals, user.tenantId);
    };

  return {
    async list(request: Request, res: Response): Promise<void> {
      const req = request as MarketplaceRequest;
      try {
        const user = req.user as CapabilityUser;
        const sort = queryString(req.query.sort);
        const kind = queryString(req.query.kind);
        const shared = flag(req.query.shared);
        const principals = await principalsOf(req);
        const result = await deps.browseListings({
          viewerId: user.id,
          principals,
          sort: LISTING_SORTS.includes(sort as ListingSort) ? (sort as ListingSort) : 'newest',
          limit: normalizeLimit(req.query.limit, {
            fallback: Math.min(browseConfig(req).pageSize, browseConfig(req).maxPageSize),
            max: browseConfig(req).maxPageSize,
          }),
          ...(isListingKind(kind) && { kind }),
          category: queryString(req.query.category),
          q: queryString(req.query.q),
          cursor: queryString(req.query.cursor),
          shared,
          mine: flag(req.query.mine),
          maxSharedIds: browseConfig(req).maxSharedIds,
          maxSearchCandidates: browseConfig(req).maxSearchCandidates,
          riseMarginMs: browseConfig(req).riseMarginMs,
          catchUpLimit: browseConfig(req).catchUpLimit,
        });
        if (!result.ok) {
          sendFailure(res, result.error.code);
          return;
        }
        const { items, nextCursor, truncated } = result.value;
        const agents = kind === 'agent' && !shared ? agentsOf(req, principals, items) : undefined;
        const page: TListingPage = {
          items: await toSummaries(deps, items, user.id, agents),
          nextCursor,
          truncated,
        };
        res.json(page);
      } catch (error) {
        fail(res, error, 'list');
      }
    },

    async detail(request: Request, res: Response): Promise<void> {
      const req = request as MarketplaceRequest;
      try {
        const user = req.user as CapabilityUser;
        const result = await deps.getListingDetail(
          req.params.slug,
          {
            userId: user.id,
            principals: () => principalsOf(req),
            canManage: () => deps.hasCapability(user, SystemCapabilities.MANAGE_MARKETPLACE),
          },
          { maxVersions: browseConfig(req).maxVersions },
        );
        if (!result.ok) {
          sendFailure(res, ListingErrorCodes.NOT_FOUND);
          return;
        }
        const [summary] = await toSummaries(deps, [result.value.listing], user.id);
        res.json(toDetail(result.value, summary));
      } catch (error) {
        fail(res, error, 'detail');
      }
    },

    async promoted(request: Request, res: Response): Promise<void> {
      const req = request as MarketplaceRequest;
      try {
        const user = req.user as CapabilityUser;
        const rows = await deps.getPromotedListings({ max: browseConfig(req).maxPromoted });
        const body: TPromotedListings = { items: await toSummaries(deps, rows, user.id) };
        res.json(body);
      } catch (error) {
        fail(res, error, 'promoted');
      }
    },
  };
}

import { logger, SystemCapabilities } from '@librechat/data-schemas';
import {
  isListingKind,
  LISTING_SORTS,
  ListingErrorCodes,
  getMarketplaceConfig,
} from 'librechat-data-provider';
import type {
  ListingSort,
  TListingPage,
  TListingDetail,
  TListingSummary,
  TPromotedListings,
} from 'librechat-data-provider';
import type {
  ListingRow,
  BrowseListingsParams,
  ListingDetailRecord,
  ListingBrowseMethods,
} from '@librechat/data-schemas';
import type { Request, Response } from 'express';
import type { CapabilityUser, HasCapabilityFn } from '~/middleware/capabilities';
import type { MarketplaceRequest } from './http';
import { normalizeLimit, queryString } from '~/utils/query';
import { getSafeErrorMetadata } from '~/utils/errors';
import { sendFailure } from './http';

export interface ListingReadDeps extends ListingBrowseMethods {
  getUserPrincipals: (params: {
    userId: string;
    role?: string | null;
    idOnTheSource?: string | null;
  }) => Promise<Array<{ principalType: string; principalId?: string | { toString(): string } }>>;
  hasCapability: HasCapabilityFn;
}

/** The browse limits of the request's resolved marketplace config. */
const browseConfig = (req: MarketplaceRequest) =>
  getMarketplaceConfig(req.config?.config?.marketplace).browse;

const iso = (date?: Date | string): string | undefined =>
  date ? new Date(date).toISOString() : undefined;

/**
 * Maps rows to the response shape. The source resource, the materialized server and search
 * tokens are never selected, so none of them can reach a response. Per-viewer decorations that
 * arrive with installs (link 5) attach here, from one batched read started beside the authors.
 */
async function toSummaries(
  deps: ListingReadDeps,
  rows: ListingRow[],
  viewerId: string,
): Promise<TListingSummary[]> {
  const authors = await deps.getListingAuthors(rows.map((row) => row.ownerId));
  return rows.map((row) => {
    const owner = row.ownerId.toString();
    const author = authors.get(owner);
    return {
      id: row._id.toString(),
      kind: row.kind,
      slug: row.slug,
      state: row.state,
      visibility: row.visibility,
      card: row.card,
      author: author ? { id: owner, ...author } : null,
      installs: row.stats?.installs ?? 0,
      ...(row.latestVersion !== undefined && { version: row.latestVersion }),
      promoted: row.promoted === true,
      mine: owner === viewerId,
      ...(row.publishedAt && { publishedAt: iso(row.publishedAt) }),
      ...(row.updatedAt && { updatedAt: iso(row.updatedAt) }),
    };
  });
}

function toDetail(record: ListingDetailRecord, listing: TListingSummary): TListingDetail {
  const { version, versions } = record;
  return {
    listing,
    version: version && {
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
    const found = await deps.getUserPrincipals({
      userId: user.id,
      role: user.role,
      idOnTheSource: user.idOnTheSource,
    });
    return found.map(({ principalType, principalId }) => ({
      principalType,
      principalId: principalId == null ? undefined : String(principalId),
    }));
  };

  return {
    async list(request: Request, res: Response): Promise<void> {
      const req = request as MarketplaceRequest;
      try {
        const user = req.user as CapabilityUser;
        const sort = queryString(req.query.sort);
        const kind = queryString(req.query.kind);
        const result = await deps.browseListings({
          viewerId: user.id,
          principals: await principalsOf(req),
          sort: LISTING_SORTS.includes(sort as ListingSort) ? (sort as ListingSort) : 'newest',
          limit: normalizeLimit(req.query.limit, {
            fallback: Math.min(browseConfig(req).pageSize, browseConfig(req).maxPageSize),
            max: browseConfig(req).maxPageSize,
          }),
          ...(isListingKind(kind) && { kind }),
          category: queryString(req.query.category),
          q: queryString(req.query.q),
          cursor: queryString(req.query.cursor),
          shared: flag(req.query.shared),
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
        const page: TListingPage = {
          items: await toSummaries(deps, items, user.id),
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

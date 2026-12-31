import { useMemo, useRef, useState, useEffect } from 'react';
import { Search, Sparkles, ClipboardCheck } from 'lucide-react';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import { Button, Skeleton, EmptyState, SectionIcons, InfoHoverCard } from '@librechat/client';
import {
  QueryKeys,
  Permissions,
  LISTING_KINDS,
  LISTING_SORTS,
  PermissionTypes,
  ListingCursorErrorCodes,
} from 'librechat-data-provider';
import type { ListingKind, ListingSort } from 'librechat-data-provider';
import type React from 'react';
import type { TranslationKeys } from '~/hooks';
import {
  useGetStartupConfig,
  useGetAgentCategoriesQuery,
  useListingsInfiniteQuery,
  usePromotedListingsQuery,
} from '~/data-provider';
import { useReportedListingsQuery, useReviewQueueQuery } from '~/data-provider/Marketplace/review';
import { WorkspaceActions, WorkspaceSearch } from '~/components/Workspace/presentation';
import MarketplaceAdminSettings from '~/components/Agents/MarketplaceAdminSettings';
import useLoadFailure, { useStaleFailure } from '~/hooks/useLoadFailure';
import { MARKETPLACE_REVIEW_PATH } from '~/components/Workspace/paths';
import { TableSkeletons } from '~/components/Workspace/Skeletons';
import EdgeFades, { fadeInset } from '~/components/ui/EdgeFades';
import WorkspaceTabs from '~/components/Workspace/Tabs';
import SearchBar from '~/components/Agents/SearchBar';
import AgentGrid from '~/components/Agents/AgentGrid';
import { useHasAccess, useLocalize } from '~/hooks';
import LoadError from '~/components/ui/LoadError';
import Listings, { Featured } from './Listings';
import { KINDS, errorCode } from './meta';
import Filters, { ALL } from './Filters';
import useRetryDelays from './delays';
import { cn } from '~/utils';

function ReviewDot() {
  const localize = useLocalize();
  const pending = useReviewQueueQuery(true);
  const reported = useReportedListingsQuery(true);
  const waiting = [pending, reported].some(
    (query) =>
      query.isSuccess &&
      query.fetchStatus === 'idle' &&
      query.data.pages.some((page) => page.items.length > 0),
  );

  // Clearing already completed approvals can leave an empty page before pending items.
  const { data, fetchNextPage, fetchStatus, isSuccess, hasNextPage } = pending;
  useEffect(() => {
    if (!waiting && isSuccess && fetchStatus === 'idle' && hasNextPage) {
      void fetchNextPage({ cancelRefetch: false });
    }
  }, [waiting, isSuccess, fetchStatus, hasNextPage, data, fetchNextPage]);

  return waiting ? (
    <>
      <span
        className="bg-text-primary absolute top-0 right-0 size-1.5 translate-x-1/2 -translate-y-1/2 rounded-full"
        aria-hidden="true"
      />
      <span className="sr-only">{localize('com_marketplace_review_waiting')}</span>
    </>
  ) : null;
}

/** Synthetic entries of the legacy list: they are views, not categories a listing can carry. */
const SYSTEM_CATEGORIES = new Set(['all', 'promoted']);

/** The list's shape while it loads, announced once. */
function Skeletons() {
  const localize = useLocalize();
  return (
    <div aria-busy="true" className="flex flex-col gap-3">
      <span className="sr-only" role="status">
        {localize('com_ui_loading')}
      </span>
      {/* The line that counts the listings. */}
      <div className="flex h-5 items-center" aria-hidden="true">
        <Skeleton className="h-3.5 w-20 rounded" />
      </div>
      <TableSkeletons listing />
    </div>
  );
}

/** Browse for Marketplace v2: kind tabs, a search, one filter menu, the promoted row, a list.
 *  The workspace shell around it draws the page's name and holds the search and the actions. */
export default function Marketplace() {
  const localize = useLocalize();
  const [params, setParams] = useSearchParams();
  const [seen, setSeen] = useState<string[]>([]);
  const scroller = useRef<HTMLDivElement>(null);
  const { data: config } = useGetStartupConfig();
  const agents = useHasAccess({
    permissionType: PermissionTypes.AGENTS,
    permission: Permissions.USE,
  });
  const { search } = useLocation();
  /** Carried to a listing, so its Back returns to this exact search. */
  const origin = useMemo(() => ({ from: search }), [search]);

  const q = params.get('q') ?? '';
  const kindParam = params.get('kind');
  const kind = (LISTING_KINDS as readonly string[]).includes(kindParam ?? '')
    ? (kindParam as ListingKind)
    : undefined;
  const category = params.get('category') || undefined;
  const mine = params.get('mine') === '1';
  /** The server applies Mine alone, in its own order: a stale Shared or sort beside it is dropped. */
  const shared = params.get('shared') === '1' && !mine;
  const sortParam = params.get('sort');
  const sort: ListingSort =
    !mine && (LISTING_SORTS as readonly string[]).includes(sortParam ?? '')
      ? (sortParam as ListingSort)
      : 'newest';

  const filters = useMemo(
    () => ({ kind, category, q: q || undefined, sort, mine, shared }),
    [kind, category, q, sort, mine, shared],
  );
  const filterKey = JSON.stringify(filters);
  const listKey = useMemo(() => [QueryKeys.listings, filters] as const, [filters]);
  const list = useListingsInfiniteQuery(filters);
  const loadError = useLoadFailure(list, filterKey, listKey);
  const cursorMismatch =
    list.isError && errorCode(list.error) === ListingCursorErrorCodes.ORDERING_MISMATCH;
  const staleError = useStaleFailure(
    cursorMismatch ? { ...list, fetchNextPage: list.refetch } : list,
    filterKey,
    listKey,
  );
  const delays = useRetryDelays();
  const filtered = kind != null || category != null || q !== '' || mine || shared;
  const promoted = usePromotedListingsQuery({ enabled: !filtered });
  /* The legacy Agents grid has a category list of its own, so the picker works before any listing is seen. */
  const agentCategories = useGetAgentCategoriesQuery({ enabled: kind === 'agent' });

  const rail = useMemo(
    () => (filtered ? [] : (promoted.data?.items.slice(0, 3) ?? [])),
    [filtered, promoted.data],
  );
  /** Rows kept from the previous filters belong to another scope (Mine shows only the caller's), so they are not shown. */
  const data = list.isPreviousData ? undefined : list.data;
  const items = useMemo(() => {
    const all = [
      ...new Map(
        (data?.pages.flatMap((page) => page.items) ?? []).map((item) => [item.id, item]),
      ).values(),
    ];
    const railed = new Set(rail.map((item) => item.id));
    return railed.size === 0 ? all : all.filter((item) => !railed.has(item.id));
  }, [data, rail]);
  const truncated = data?.pages.some((page) => page.truncated) === true;
  const loading = list.isLoading || list.isPreviousData;
  /* An agent that a listing in the list stands for is that row, not one more below. */
  const listed = useMemo(() => new Set(items.flatMap((item) => item.agentIds ?? [])), [items]);
  const [covered, setCovered] = useState(false);

  /* Categories are not their own endpoint: the filter offers every one a page has shown. */
  const categories = useMemo(() => {
    const next = new Set(seen);
    if (kind === 'agent') {
      agentCategories.data?.forEach(
        (item) => item.value && !SYSTEM_CATEGORIES.has(item.value) && next.add(item.value),
      );
    }
    /** Promoted listings are filtered out of `items`, so their categories are read from the rail. */
    [...items, ...rail].forEach((item) => item.card.category && next.add(item.card.category));
    if (category) {
      next.add(category);
    }
    return [...next].sort();
  }, [items, rail, seen, category, kind, agentCategories.data]);
  if (categories.length !== seen.length) {
    setSeen(categories);
  }
  /** The legacy list carries a display label per category; `com_` labels are locale keys. */
  const labels = useMemo(() => {
    const map = new Map<string, string>();
    agentCategories.data?.forEach((item) => {
      if (!item.value || !item.label) {
        return;
      }
      map.set(
        item.value,
        item.label.startsWith('com_') ? localize(item.label as TranslationKeys) : item.label,
      );
    });
    return map;
  }, [agentCategories.data, localize]);

  const update = (changes: Record<string, string | undefined>) => {
    const next = new URLSearchParams(params);
    Object.entries(changes).forEach(([key, value]) =>
      value ? next.set(key, value) : next.delete(key),
    );
    setParams(next);
  };

  /** The v1 list has no shared-only filter, so it would contradict the selected control; it needs agent access. */
  const legacy = kind === 'agent' && !shared && agents;
  let results: React.ReactNode;
  if (loadError && items.length === 0) {
    results = (
      <div className="flex min-h-64 flex-1 flex-col">
        <LoadError
          title={localize('com_marketplace_error_load')}
          failure={loadError}
          retryDelaysMs={delays}
        />
      </div>
    );
  } else if (staleError && items.length === 0) {
    results = (
      <LoadError beside title={localize('com_marketplace_error_load')} failure={staleError} />
    );
  } else if (loading) {
    results = <Skeletons />;
  } else if (items.length === 0 && !list.hasNextPage) {
    results =
      rail.length > 0 ? null : (
        <div className={cn('flex min-h-64 items-center justify-center', !legacy && 'flex-1')}>
          {filtered ? (
            <EmptyState icon={Search} title={localize('com_marketplace_empty_filtered')} />
          ) : (
            <EmptyState icon={SectionIcons.marketplace} title={localize('com_marketplace_empty')} />
          )}
        </div>
      );
  } else {
    results = (
      <div className={cn(list.isFetching && !list.isFetchingNextPage && 'opacity-70')}>
        {items.length > 0 && <Listings items={items} mine={mine} origin={origin} />}
        {staleError && (
          <LoadError
            beside
            className="mt-3"
            title={localize('com_marketplace_error_load')}
            failure={staleError}
          />
        )}
        {list.hasNextPage && !staleError && (
          <div className="mt-4 flex justify-center">
            <Button
              variant="outline"
              disabled={list.isFetchingNextPage}
              onClick={() => void list.fetchNextPage({ cancelRefetch: false })}
            >
              {localize(list.isFetchingNextPage ? 'com_ui_loading' : 'com_marketplace_more')}
            </Button>
          </div>
        )}
      </div>
    );
  }

  const count = items.length + rail.length;
  const showCount = !loading && !loadError && count > 0;
  const moderator = config?.marketplaceModerator === true;
  const heading = 'text-text-primary mb-2 flex items-center gap-1.5 text-sm font-semibold';

  return (
    <section
      className="flex h-full min-h-0 flex-col"
      aria-label={localize('com_marketplace_title')}
    >
      <WorkspaceSearch>
        <Filters
          sort={sort}
          mine={mine}
          shared={shared}
          category={category}
          categories={categories}
          labels={labels}
          update={update}
        />
        <SearchBar
          value={q}
          onSearch={(value) => {
            if (value.trim() !== q) {
              update({ q: value.trim() || undefined });
            }
          }}
          label={localize('com_marketplace_search')}
          instructions={localize('com_marketplace_search_instructions')}
          className="min-w-0 flex-1 md:min-w-56"
        />
      </WorkspaceSearch>
      <WorkspaceActions>
        <MarketplaceAdminSettings />
        {moderator && (
          <Button asChild variant="outline" size="sm">
            <Link to={MARKETPLACE_REVIEW_PATH} className="relative">
              <ClipboardCheck className="size-4 shrink-0" aria-hidden="true" />
              {localize('com_marketplace_review')}
              <ReviewDot />
            </Link>
          </Button>
        )}
      </WorkspaceActions>
      <WorkspaceTabs
        label={localize('com_marketplace_kind_filter')}
        tabs={[ALL, ...LISTING_KINDS].map((value) => ({
          id: value,
          label: localize(
            value === ALL ? 'com_marketplace_kind_all' : KINDS[value as ListingKind].many,
          ),
        }))}
        selected={kind ?? ALL}
        onSelect={(value) => update({ kind: value === ALL ? undefined : value })}
      >
        <div className="relative flex min-h-0 flex-1 flex-col">
          <div
            ref={scroller}
            className={cn(
              'flex min-h-0 flex-1 flex-col gap-6 overflow-x-hidden overflow-y-auto',
              fadeInset,
            )}
          >
            {rail.length > 0 && (
              <section aria-labelledby="marketplace-promoted">
                <h2 id="marketplace-promoted" className={heading}>
                  <Sparkles className="text-text-secondary size-4" aria-hidden="true" />
                  {localize('com_marketplace_promoted')}
                </h2>
                <Featured items={rail} origin={origin} />
              </section>
            )}
            <div className={cn('flex flex-col gap-3', !legacy && 'flex-1')}>
              {showCount && (
                <div className="flex items-center gap-1.5">
                  <p
                    id="search-results-count"
                    className="text-text-secondary text-sm"
                    role="status"
                  >
                    {localize(
                      list.hasNextPage ? 'com_marketplace_count_more' : 'com_marketplace_count',
                      { count },
                    )}
                  </p>
                  {truncated && (
                    <InfoHoverCard icon="info" text={localize('com_marketplace_truncated')} />
                  )}
                </div>
              )}
              {results}
            </div>
            {legacy && (
              <section aria-labelledby="marketplace-shared-with-you" hidden={covered}>
                <h2 id="marketplace-shared-with-you" className={heading}>
                  {localize('com_marketplace_shared_with_you')}
                </h2>
                {/* The v1 list: agents this account can open that no listing above stands for. */}
                <AgentGrid
                  compact
                  embedded
                  category={category ?? 'all'}
                  sort={sort}
                  searchQuery={q}
                  mine={mine ? 1 : 0}
                  scrollElementRef={scroller}
                  exclude={listed}
                  pending={loading && list.isFetching && list.failureCount === 0 && !loadError}
                  hasListings={showCount}
                  onCovered={setCovered}
                />
              </section>
            )}
          </div>
          <EdgeFades surface="page" />
        </div>
      </WorkspaceTabs>
    </section>
  );
}

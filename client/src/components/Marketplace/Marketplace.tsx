import { useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { LISTING_KINDS, LISTING_SORTS } from 'librechat-data-provider';
import { Alert, Button, Dropdown, EmptyState, Skeleton } from '@librechat/client';
import { Users, UserRound, ClipboardCheck, ArrowDownWideNarrow } from 'lucide-react';
import type { ListingKind, ListingSort, TListingSummary } from 'librechat-data-provider';
import type React from 'react';
import type { TranslationKeys } from '~/hooks';
import {
  useGetStartupConfig,
  useGetAgentCategoriesQuery,
  useListingsInfiniteQuery,
  usePromotedListingsQuery,
} from '~/data-provider';
import MarketplaceAdminSettings from '~/components/Agents/MarketplaceAdminSettings';
import { MARKETPLACE_REVIEW_PATH } from '~/components/Workspace/paths';
import { DEFAULT_APP_TITLE } from '~/utils/documentTitle';
import { useDocumentTitle, useLocalize } from '~/hooks';
import SearchBar from '~/components/Agents/SearchBar';
import AgentGrid from '~/components/Agents/AgentGrid';
import ListingCard from './ListingCard';
import { KINDS } from './meta';
import { cn } from '~/utils';

/** The "All categories" option; a real empty value would render as an empty label. */
const ALL = '__all__';
/** Synthetic entries of the legacy list: they are views, not categories a listing can carry. */
const SYSTEM_CATEGORIES = new Set(['all', 'promoted']);
const GRID = 'grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3';

function Grid({ items }: { items: TListingSummary[] }) {
  return (
    /** List roles on divs: the global `li a` rule would underline and recolor each card's title. */
    <div role="list" className={GRID}>
      {items.map((listing) => (
        <div role="listitem" key={listing.id} className="min-w-0">
          <ListingCard listing={listing} />
        </div>
      ))}
    </div>
  );
}

function Skeletons() {
  return (
    <div className={GRID} aria-hidden="true">
      {Array.from({ length: 6 }, (_, index) => (
        <Skeleton key={index} className="h-40" />
      ))}
    </div>
  );
}

/** Browse for Marketplace v2: search, sort, kind and category filters, a promoted rail, a grid. */
export default function Marketplace() {
  const localize = useLocalize();
  const [params, setParams] = useSearchParams();
  const [seen, setSeen] = useState<string[]>([]);
  const scroller = useRef<HTMLDivElement>(null);
  const { data: config } = useGetStartupConfig();
  useDocumentTitle(`${localize('com_marketplace_title')} | ${DEFAULT_APP_TITLE}`);

  const q = params.get('q') ?? '';
  const kindParam = params.get('kind');
  const kind = (LISTING_KINDS as readonly string[]).includes(kindParam ?? '')
    ? (kindParam as ListingKind)
    : undefined;
  const sortParam = params.get('sort');
  const sort: ListingSort = (LISTING_SORTS as readonly string[]).includes(sortParam ?? '')
    ? (sortParam as ListingSort)
    : 'newest';
  const category = params.get('category') || undefined;
  const mine = params.get('mine') === '1';
  const shared = params.get('shared') === '1';

  const filters = { kind, category, q: q || undefined, sort, mine, shared };
  const list = useListingsInfiniteQuery(filters);
  const filtered = kind != null || category != null || q !== '' || mine || shared;
  const promoted = usePromotedListingsQuery({ enabled: !filtered });
  /* The legacy Agents grid has a category list of its own, so the picker works before any listing is seen. */
  const agentCategories = useGetAgentCategoriesQuery({ enabled: kind === 'agent' });

  const rail = useMemo(
    () => (filtered ? [] : (promoted.data?.items.slice(0, 3) ?? [])),
    [filtered, promoted.data],
  );
  const items = useMemo(() => {
    const all = [
      ...new Map(
        (list.data?.pages.flatMap((page) => page.items) ?? []).map((item) => [item.id, item]),
      ).values(),
    ];
    const railed = new Set(rail.map((item) => item.id));
    return railed.size === 0 ? all : all.filter((item) => !railed.has(item.id));
  }, [list.data, rail]);
  const truncated = list.data?.pages.some((page) => page.truncated) === true;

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

  const sorts = LISTING_SORTS.map((value) => ({
    value,
    label: localize(value === 'newest' ? 'com_agents_sort_newest' : 'com_agents_sort_popular'),
  }));
  const categoryOptions = [
    { value: ALL, label: localize('com_marketplace_all_categories') },
    ...categories.map((value) => ({ value, label: labels.get(value) ?? value })),
  ];

  let results: React.ReactNode;
  if (list.isError) {
    results = (
      <Alert variant="error">
        <span>{localize('com_marketplace_error_load')}</span>
        <Button variant="outline" size="sm" className="ms-3" onClick={() => list.refetch()}>
          {localize('com_ui_retry')}
        </Button>
      </Alert>
    );
  } else if (list.isLoading) {
    results = <Skeletons />;
  } else if (items.length === 0 && !list.hasNextPage) {
    results =
      rail.length > 0 ? null : (
        <EmptyState
          icon={KINDS[kind ?? 'agent'].icon}
          title={localize('com_marketplace_empty')}
          description={localize(
            filtered ? 'com_marketplace_empty_filtered' : 'com_marketplace_empty_all',
          )}
        />
      );
  } else {
    results = (
      <div className={cn(list.isFetching && !list.isFetchingNextPage && 'opacity-70')}>
        {items.length > 0 && <Grid items={items} />}
        {truncated && (
          <p className="text-text-tertiary mt-3 text-xs">{localize('com_marketplace_truncated')}</p>
        )}
        {list.hasNextPage && (
          <div className="mt-4 flex justify-center">
            <Button
              variant="outline"
              disabled={list.isFetchingNextPage}
              onClick={() => list.fetchNextPage()}
            >
              {localize(list.isFetchingNextPage ? 'com_ui_loading' : 'com_marketplace_more')}
            </Button>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <h1 className="sr-only">{localize('com_marketplace_title')}</h1>
      <div className="border-border-light shrink-0 border-b p-3">
        <div className="flex flex-wrap items-center gap-2">
          <SearchBar
            value={q}
            onSearch={(value) => {
              if (value.trim() !== q) {
                update({ q: value.trim() || undefined });
              }
            }}
            label={localize('com_marketplace_search')}
            className="min-w-[min(100%,10rem)] flex-1"
          />
          <MarketplaceAdminSettings />
          <Dropdown
            value={sort}
            onChange={(value) => update({ sort: value === 'newest' ? undefined : value })}
            options={sorts}
            sizeClasses="w-40 max-w-[calc(100vw-1.5rem)]"
            icon={<ArrowDownWideNarrow className="size-3.5 shrink-0" aria-hidden="true" />}
            shape="default"
            variant="compact"
            triggerClassName="w-40 max-w-full"
            ariaLabel={localize('com_agents_sort_label')}
          />
          <Button
            variant="outline-toggle"
            size="compact"
            aria-pressed={mine}
            onClick={() => update({ mine: mine ? undefined : '1' })}
          >
            <UserRound className="size-3.5 shrink-0" aria-hidden="true" />
            {localize('com_marketplace_mine')}
          </Button>
          {config?.marketplaceModerator === true && (
            <Button asChild variant="outline" size="compact">
              <Link to={MARKETPLACE_REVIEW_PATH}>
                <ClipboardCheck className="size-3.5 shrink-0" aria-hidden="true" />
                {localize('com_marketplace_review')}
              </Link>
            </Button>
          )}
        </div>
        <div
          role="group"
          aria-label={localize('com_marketplace_kind_filter')}
          className="mt-3 flex flex-wrap items-center gap-1.5"
        >
          <Button
            variant="outline-toggle"
            size="compact"
            aria-pressed={kind == null}
            onClick={() => update({ kind: undefined })}
          >
            {localize('com_marketplace_kind_all')}
          </Button>
          {LISTING_KINDS.map((value) => (
            <Button
              key={value}
              variant="outline-toggle"
              size="compact"
              aria-pressed={kind === value}
              onClick={() => update({ kind: value })}
            >
              {localize(KINDS[value].many)}
            </Button>
          ))}
          <Button
            variant="outline-toggle"
            size="compact"
            aria-pressed={shared}
            className="ms-auto"
            onClick={() => update({ shared: shared ? undefined : '1' })}
          >
            <Users className="size-3.5 shrink-0" aria-hidden="true" />
            {localize('com_marketplace_shared')}
          </Button>
          {categories.length > 0 && (
            <Dropdown
              value={category ?? ALL}
              onChange={(value) => update({ category: value === ALL ? undefined : value })}
              options={categoryOptions}
              sizeClasses="w-44 max-w-[calc(100vw-1.5rem)]"
              shape="default"
              variant="compact"
              triggerClassName="w-44 max-w-full"
              ariaLabel={localize('com_ui_category')}
            />
          )}
        </div>
      </div>
      <div ref={scroller} className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto p-3">
        {rail.length > 0 && (
          <section aria-labelledby="marketplace-promoted" className="mb-6">
            <h2 id="marketplace-promoted" className="text-text-primary mb-2 text-sm font-semibold">
              {localize('com_marketplace_promoted')}
            </h2>
            <Grid items={rail} />
          </section>
        )}
        {results}
        {/* The v1 list has no shared-only filter, so it would contradict the selected control. */}
        {kind === 'agent' && !shared && (
          <section aria-labelledby="marketplace-shared-with-you" className="mt-8">
            <h2
              id="marketplace-shared-with-you"
              className="text-text-primary mb-2 text-sm font-semibold"
            >
              {localize('com_marketplace_shared_with_you')}
            </h2>
            {/* The v1 list: agents this account can open that were never published as listings. */}
            <AgentGrid
              compact
              embedded
              category={category ?? 'all'}
              sort={sort}
              searchQuery={q}
              mine={mine ? 1 : 0}
              scrollElementRef={scroller}
            />
          </section>
        )}
      </div>
    </div>
  );
}

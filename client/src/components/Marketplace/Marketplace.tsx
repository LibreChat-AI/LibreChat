import { useMemo, useRef, useState } from 'react';
import { Sparkles, ClipboardCheck } from 'lucide-react';
import { Link, useSearchParams } from 'react-router-dom';
import { LISTING_KINDS, LISTING_SORTS } from 'librechat-data-provider';
import { Alert, Radio, Button, Skeleton, EmptyState } from '@librechat/client';
import type { ListingKind, ListingSort } from 'librechat-data-provider';
import type React from 'react';
import {
  useGetStartupConfig,
  useListingsInfiniteQuery,
  usePromotedListingsQuery,
} from '~/data-provider';
import MarketplaceAdminSettings from '~/components/Agents/MarketplaceAdminSettings';
import { MARKETPLACE_REVIEW_PATH } from '~/components/Workspace/paths';
import { DEFAULT_APP_TITLE } from '~/utils/documentTitle';
import { useDocumentTitle, useLocalize } from '~/hooks';
import SearchBar from '~/components/Agents/SearchBar';
import AgentGrid from '~/components/Agents/AgentGrid';
import Listings, { Featured } from './Listings';
import Filters, { ALL } from './Filters';
import PageError from './PageError';
import { KINDS } from './meta';
import { cn } from '~/utils';

function Skeletons() {
  return (
    <div className="flex flex-col gap-2" aria-hidden="true">
      {Array.from({ length: 6 }, (_, index) => (
        <Skeleton key={index} className="h-12" />
      ))}
    </div>
  );
}

/** Browse for Marketplace v2: kind tabs, a search, one filter menu, the promoted row, a list. */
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
  const category = params.get('category') || undefined;
  const mine = params.get('mine') === '1';
  /** The server applies Mine alone, in its own order: a stale Shared or sort beside it is dropped. */
  const shared = params.get('shared') === '1' && !mine;
  const sortParam = params.get('sort');
  const sort: ListingSort =
    !mine && (LISTING_SORTS as readonly string[]).includes(sortParam ?? '')
      ? (sortParam as ListingSort)
      : 'newest';

  const filters = { kind, category, q: q || undefined, sort, mine, shared };
  const list = useListingsInfiniteQuery(filters);
  const filtered = kind != null || category != null || q !== '' || mine || shared;
  const promoted = usePromotedListingsQuery({ enabled: !filtered });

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
    /** Promoted listings are filtered out of `items`, so their categories are read from the rail. */
    [...items, ...rail].forEach((item) => item.card.category && next.add(item.card.category));
    if (category) {
      next.add(category);
    }
    return [...next].sort();
  }, [items, rail, seen, category]);
  if (categories.length !== seen.length) {
    setSeen(categories);
  }

  const update = (changes: Record<string, string | undefined>) => {
    const next = new URLSearchParams(params);
    Object.entries(changes).forEach(([key, value]) =>
      value ? next.set(key, value) : next.delete(key),
    );
    setParams(next);
  };

  let results: React.ReactNode;
  if (list.isError && !list.data) {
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
        {items.length > 0 && <Listings items={items} />}
        {truncated && (
          <p className="text-text-tertiary mt-3 text-xs">{localize('com_marketplace_truncated')}</p>
        )}
        {list.isError && (
          <PageError
            message="com_marketplace_error_load"
            busy={list.isFetching}
            onRetry={() => list.fetchNextPage()}
          />
        )}
        {list.hasNextPage && !list.isError && (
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

  const count = items.length + rail.length;
  const moderator = config?.marketplaceModerator === true;
  const heading = 'text-text-primary mb-2 flex items-center gap-1.5 text-sm font-semibold';

  return (
    <div
      ref={scroller}
      className="text-text-primary min-h-0 flex-1 overflow-x-hidden overflow-y-auto"
    >
      <div className="mx-auto flex w-full max-w-6xl flex-col gap-6 px-4 py-4 md:px-6">
        <header className="flex flex-wrap items-center justify-between gap-3">
          <h1 className="text-text-primary text-xl font-semibold">
            {localize('com_marketplace_title')}
          </h1>
          <div className="flex items-center gap-2">
            <MarketplaceAdminSettings />
            {moderator && (
              <Button asChild variant="outline">
                <Link to={MARKETPLACE_REVIEW_PATH}>
                  <ClipboardCheck className="size-4 shrink-0" aria-hidden="true" />
                  {localize('com_marketplace_review')}
                </Link>
              </Button>
            )}
          </div>
        </header>
        {rail.length > 0 && (
          <section aria-labelledby="marketplace-promoted">
            <h2 id="marketplace-promoted" className={heading}>
              <Sparkles className="text-text-secondary size-4" aria-hidden="true" />
              {localize('com_marketplace_promoted')}
            </h2>
            <Featured items={rail} />
          </section>
        )}
        <div className="flex flex-col gap-3">
          <Radio
            wrap
            className="self-start"
            value={kind ?? ALL}
            onChange={(value) => update({ kind: value === ALL ? undefined : value })}
            aria-label={localize('com_marketplace_kind_filter')}
            options={[ALL, ...LISTING_KINDS].map((value) => ({
              value,
              label: localize(
                value === ALL ? 'com_marketplace_kind_all' : KINDS[value as ListingKind].many,
              ),
            }))}
          />
          <div className="flex items-center gap-2">
            <SearchBar
              value={q}
              onSearch={(value) => {
                if (value.trim() !== q) {
                  update({ q: value.trim() || undefined });
                }
              }}
              label={localize('com_marketplace_search')}
              className="min-w-0 flex-1"
            />
            <Filters
              sort={sort}
              mine={mine}
              shared={shared}
              category={category}
              categories={categories}
              update={update}
            />
          </div>
          {!list.isLoading && !(list.isError && !list.data) && count > 0 && (
            <p className="text-text-secondary text-sm" role="status">
              {localize('com_marketplace_count', {
                0: `${count}${list.hasNextPage ? '+' : ''}`,
              })}
            </p>
          )}
          {results}
        </div>
        {/* The v1 list has no shared-only filter, so it would contradict the selected control. */}
        {kind === 'agent' && !shared && (
          <section aria-labelledby="marketplace-shared-with-you">
            <h2 id="marketplace-shared-with-you" className={heading}>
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

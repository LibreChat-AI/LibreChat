import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation } from 'react-router-dom';
import { Chip, SectionIcons } from '@librechat/client';
import {
  QueryKeys,
  Permissions,
  LISTING_SORTS,
  PermissionTypes,
  ListingCursorErrorCodes,
} from 'librechat-data-provider';
import type { ListingKind, TListingSummary } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import type { Entry, EntryGroup, Show } from '~/components/Agents/List';
import {
  List,
  Problem,
  usePlace,
  useAgentRows,
  useOffline,
  useCategoryLabels,
} from '~/components/Agents/List';
import useLoadFailure, { joinFailures, useStaleFailure } from '~/hooks/useLoadFailure';
import { useListingsInfiniteQuery, usePromotedListingsQuery } from '~/data-provider';
import { useDetails } from '~/components/Agents/VirtualizedAgentGrid';
import { useAuthContext, useHasAccess, useLocalize } from '~/hooks';
import { TileSkeletons } from '~/components/Workspace/Skeletons';
import { KINDS, STATES, errorCode, formatCount } from './meta';
import { listingPath } from '~/components/Workspace/paths';
import { TITLE } from '~/components/Workspace/rows';
import { Tile } from '~/components/Workspace/Tile';
import LoadError from '~/components/ui/LoadError';
import { insertUserName } from '~/utils/name';
import Picture from '~/components/ui/Picture';
import useRetryDelays from './delays';
import useFilters from './Filters';
import { cn } from '~/utils';

export function viewerSummary({ kind, card }: TListingSummary, name?: string): string | undefined {
  return kind === 'agent' && card.summary ? insertUserName(card.summary, name) : card.summary;
}

export const MUTED = 'text-text-secondary block truncate text-sm';

export function Title({
  listing = false,
  kind,
  summary,
  meta,
  children,
}: {
  listing?: boolean;
  kind: ListingKind;
  summary?: string;
  meta?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className={cn(TITLE, listing ? 'sm:-ms-2' : 'sm:items-center')}>
      <Picture icon={SectionIcons[KINDS[kind].section]} size="sm" />
      <div className="min-w-0">
        <div className="flex min-w-0 items-center gap-2">{children}</div>
        {summary ? <p className="text-text-secondary truncate text-xs">{summary}</p> : null}
        {meta != null && (
          <div className="text-text-secondary mt-1 flex flex-wrap items-center gap-1.5 text-xs">
            {meta}
          </div>
        )}
      </div>
    </div>
  );
}

export type Update = (changes: Record<string, string | undefined>, replace?: boolean) => void;

const VIEWS = new Set(['all', 'promoted']);
/** One row of three promoted cards, independent of the filters. */
const FEATURED = 3;
export default function Listings({
  params,
  update,
  kind,
}: {
  params: URLSearchParams;
  update: Update;
  kind: ListingKind | 'all';
}) {
  const localize = useLocalize();
  const { user } = useAuthContext();
  const { search } = useLocation();
  const { language } = useTranslation().i18n;
  const place = usePlace(search);
  const agentsOnly = kind === 'agent';
  const access = useHasAccess({
    permissionType: PermissionTypes.AGENTS,
    permission: Permissions.USE,
  });
  const [seen, setSeen] = useState<string[]>([]);

  const q = params.get('q') ?? '';
  const category = params.get('category') || undefined;
  const mine = params.get('mine') === '1';
  const shared = params.get('shared') === '1' && !mine;
  const sort = LISTING_SORTS.find((value) => value === params.get('sort')) || 'newest';
  let show: Show = 'all';
  if (mine) {
    show = 'mine';
  } else if (shared) {
    show = 'shared';
  }

  const filters = useMemo(
    () => ({
      kind: kind === 'all' ? undefined : kind,
      category,
      q: q || undefined,
      sort,
      mine,
      shared,
    }),
    [kind, category, q, sort, mine, shared],
  );
  const filterKey = JSON.stringify(filters);
  const listKey = useMemo(() => [QueryKeys.listings, filters] as const, [filters]);
  const list = useListingsInfiniteQuery(filters);
  const promoted = usePromotedListingsQuery();
  const moreListings = list.hasNextPage === true && !list.isPreviousData;
  const offered =
    access && agentsOnly && !shared && !list.isPreviousData && list.hasNextPage === false;
  const catalog = useAgentRows({ enabled: offered, q, show, sort, category, unlisted: true });
  const { open, details } = useDetails({ agents: catalog.agents });
  const labels = useCategoryLabels();
  const failure = useLoadFailure(list, filterKey, listKey);
  const promotedFailure = useLoadFailure(promoted);
  const catalogFailure = useLoadFailure(catalog.query, filterKey);
  const catalogStale = useStaleFailure(catalog.query, filterKey);
  const delays = useRetryDelays();
  const cursorMismatch =
    list.isError && errorCode(list.error) === ListingCursorErrorCodes.ORDERING_MISMATCH;
  const stale = useStaleFailure(
    cursorMismatch ? { ...list, fetchNextPage: list.refetch } : list,
    filterKey,
    listKey,
  );

  const featured = useMemo(
    () =>
      promoted.data?.items
        .filter((item) => kind === 'all' || item.kind === kind)
        .slice(0, FEATURED),
    [promoted.data, kind],
  );
  const listings = useMemo(
    () =>
      list.isPreviousData
        ? []
        : [
            ...new Map(
              list.data?.pages.flatMap((page) => page.items).map((item) => [item.id, item]),
            ).values(),
          ],
    [list.data, list.isPreviousData],
  );
  const agents = useMemo(() => {
    if (!offered) {
      return [];
    }
    const listed = new Set(listings.flatMap(({ agentIds }) => agentIds ?? []));
    const others = catalog.items?.filter(({ agent }) => !listed.has(agent._id ?? ''));
    return others ?? [];
  }, [offered, listings, catalog.items]);

  const groups = useMemo((): EntryGroup[] => {
    const origin = { from: search };
    const published = listings.map((listing): Entry => {
      const state = mine ? STATES[listing.state] : undefined;
      return {
        id: `listing-${listing.id}`,
        icon: SectionIcons[KINDS[listing.kind].section],
        name: listing.card.name,
        description: viewerSummary(listing, user?.name),
        author: listing.mine ? localize('com_ui_you') : listing.author?.name,
        category: labels.get(listing.card.category) ?? listing.card.category,
        updated: listing.updatedAt ?? listing.publishedAt,
        kind: kind === 'all' ? localize(KINDS[listing.kind].one) : undefined,
        installs: formatCount(listing.installs),
        badge:
          state != null || listing.installed === true ? (
            <>
              {state != null && <Chip tone="warning">{localize(state)}</Chip>}
              {listing.installed === true && (
                <Chip tone="success">{localize('com_marketplace_installed')}</Chip>
              )}
            </>
          ) : undefined,
        to: listingPath(listing.slug),
        state: origin,
      };
    });
    const others = agents.map(
      ({ agent, ...item }): Entry => ({
        ...item,
        dialog: true,
        onOpen: (event) => open(agent, event.currentTarget),
      }),
    );
    return [
      { id: 'listings', entries: published },
      {
        id: 'agents',
        label: localize('com_marketplace_shared_with_you'),
        entries: others,
      },
    ];
  }, [listings, agents, labels, mine, kind, search, user?.name, localize, open]);

  const categories = useMemo(() => {
    const next = new Set(seen);
    if (agentsOnly) {
      labels.forEach((_, value) => !VIEWS.has(value) && next.add(value));
    }
    [...listings, ...(featured ?? [])].forEach(
      (item) => item.card.category && next.add(item.card.category),
    );
    if (offered)
      catalog.items?.forEach((item) => item.agent.category && next.add(item.agent.category));
    if (category) {
      next.add(category);
    }
    return [...next];
  }, [listings, featured, catalog.items, labels, seen, category, agentsOnly, offered]);
  if (categories.length !== seen.length) {
    setSeen(categories);
  }

  const controls = useFilters({
    sort,
    mine,
    shared,
    category,
    categories: [...categories].sort((a, b) =>
      (labels.get(a) ?? a).localeCompare(labels.get(b) ?? b, language),
    ),
    labels,
    update,
  });
  const narrowed = q !== '' || category != null || show !== 'all';
  const nothing = listings.length === 0 && agents.length === 0;
  const pending = offered && catalog.query.isInitialLoading;
  const moreAgents = offered && catalog.query.hasNextPage === true;
  const waiting = nothing && (list.isLoading || list.isPreviousData || pending);
  const lost = joinFailures(
    failure ?? stale,
    failure && promotedFailure,
    offered ? (catalogFailure ?? catalogStale) : null,
  );
  const kept = nothing ? null : lost;
  const broken = nothing ? lost : null;
  const offline = useOffline(list, nothing);
  const truncated = list.data?.pages.some((page) => page.truncated) === true;

  return (
    <>
      <List
        label={localize(kind === 'all' ? 'com_marketplace_title' : KINDS[kind].many)}
        groups={groups}
        layout={kind === 'all' ? 'all' : 'listings'}
        search={{
          value: q,
          onSearch: (value) => update({ q: value.trim() || undefined }, true),
          label: localize(agentsOnly ? 'com_ui_workspace_search_agents' : 'com_marketplace_search'),
          instructions: localize('com_marketplace_search_instructions'),
        }}
        filters={controls}
        onClear={() =>
          update({
            q: undefined,
            sort: undefined,
            mine: undefined,
            shared: undefined,
            category: undefined,
          })
        }
        filtered={narrowed}
        lead={
          featured?.length ? (
            <section aria-label={localize('com_marketplace_promoted')}>
              <div role="list" className="grid grid-cols-1 gap-3 @2xl:grid-cols-3">
                {featured.map((listing) => (
                  <div
                    role="listitem"
                    key={listing.id}
                    data-card={listing.id}
                    className="grid min-w-0 grid-cols-1"
                  >
                    <Tile
                      icon={SectionIcons[KINDS[listing.kind].section]}
                      title={listing.card.name}
                      description={viewerSummary(listing, user?.name)}
                      titleBadge={
                        listing.installed ? (
                          <Chip tone="success">{localize('com_marketplace_installed')}</Chip>
                        ) : undefined
                      }
                      to={listingPath(listing.slug)}
                      state={{ from: search }}
                      onClick={(event) => {
                        if (!event.metaKey && !event.ctrlKey && !event.shiftKey)
                          place.current.opened = listing.id;
                      }}
                    />
                  </div>
                ))}
              </div>
            </section>
          ) : (
            promoted.isLoading && !offline && !broken && <TileSkeletons count={FEATURED} />
          )
        }
        loading={waiting && broken == null && offline == null}
        problem={
          (offline ?? broken) && (
            <Problem
              title={localize('com_marketplace_error_load')}
              offline={offline}
              failure={broken}
              delays={delays}
            />
          )
        }
        alert={
          kept && <LoadError beside title={localize('com_marketplace_error_load')} failure={kept} />
        }
        notice={
          truncated &&
          !list.hasNextPage && (
            <p className="text-text-secondary text-xs">{localize('com_marketplace_truncated')}</p>
          )
        }
        empty={{ icon: SectionIcons.marketplace, title: localize('com_marketplace_empty') }}
        hasMore={moreListings || moreAgents || pending || list.isLoading || list.isPreviousData}
        loadingMore={
          list.isFetchingNextPage ||
          (pending && !kept) ||
          (offered && catalog.query.isFetchingNextPage)
        }
        held={!!kept || pending || list.isLoading || list.isPreviousData}
        onLoadMore={() => {
          if (moreListings) void list.fetchNextPage({ cancelRefetch: false });
          else if (moreAgents) void catalog.query.fetchNextPage({ cancelRefetch: false });
        }}
        place={place}
      />
      {details}
    </>
  );
}

import { useCallback, useId, useMemo, useRef, useState } from 'react';
import { useAtomValue } from 'jotai';
import { Link } from 'react-router-dom';
import { Plus, Folder } from 'lucide-react';
import { Button, FilterInput, TooltipAnchor } from '@librechat/client';
import {
  chatSortAtom,
  isArchivedChatViewAtom,
  chatFilterTagsAtom,
} from '~/components/Conversations/chatFilters';
import {
  useConversationsInfiniteQuery,
  usePinnedConversationsQuery,
  useTitleGeneration,
} from '~/data-provider';
import { chatFacetParamsAtom, useFreshLocalDay } from '~/components/Conversations/facets';
import ChatFilterMenu from '~/components/Conversations/ChatFilterMenu';
import { useLocalize, useAuthContext, useDebounce } from '~/hooks';
import { WorkspaceActions, WorkspaceSearch } from './presentation';
import useNewChat from '~/hooks/Conversations/useNewChat';
import ChatList from './ChatList';

export default function Chats() {
  const localize = useLocalize();
  const { isAuthenticated } = useAuthContext();
  useTitleGeneration(isAuthenticated);
  useFreshLocalDay();
  const searchId = useId();
  const [search, setSearch] = useState('');
  const [pinned, setPinned] = useState(false);
  const query = useDebounce(search.trim(), 250);
  const sort = useAtomValue(chatSortAtom);
  const archived = useAtomValue(isArchivedChatViewAtom);
  const tags = useAtomValue(chatFilterTagsAtom);
  const facets = useAtomValue(chatFacetParamsAtom);
  const listing = useConversationsInfiniteQuery(
    {
      search: query || undefined,
      isArchived: archived || undefined,
      sortBy: sort.field,
      sortDirection: sort.direction,
      tags: tags.length ? tags : undefined,
      ...facets,
    },
    { enabled: isAuthenticated && !pinned },
  );
  /* All leads with the pins under their own heading, unless a filter narrows the list:
     the pinned query knows nothing of tags, archive or facets, so pins then sort with the rest. */
  const filtered =
    archived || tags.length > 0 || Object.values(facets).some((value) => value !== undefined);
  const pinsLead = !pinned && !filtered;
  const pins = usePinnedConversationsQuery({ enabled: isAuthenticated && (pinned || pinsLead) });
  const suspended = !pinned && (search.trim() !== query || listing.isPreviousData === true);
  /** A cursor page that failed has to be requested again. Refetching the pages
   *  already on screen would drop that cursor and can loop. The fetching flag
   *  is already clear on the render that reports the error, so the kind of
   *  request is remembered from the render before it. */
  const sawNextPageRef = useRef(false);
  const nextPageFailedRef = useRef(false);
  if (!pinned && listing.isFetchingNextPage) {
    sawNextPageRef.current = true;
  }
  if (!pinned && listing.isError) {
    if (sawNextPageRef.current) {
      nextPageFailedRef.current = true;
    }
  } else if (!pinned && !listing.isFetching && !listing.isFetchingNextPage) {
    sawNextPageRef.current = false;
    nextPageFailedRef.current = false;
  }
  /** Pins that could not be fetched leave the listing as the only source of them: they then
   *  stay in their date groups, and Retry asks for the pins again too. */
  const pinsFailed = pinsLead && pins.isError;
  const leadingPins = useMemo(
    () =>
      pinsLead && !pinsFailed
        ? (pins.data?.conversations ?? []).filter((row) =>
            (row.title ?? '').toLocaleLowerCase().includes(query.toLocaleLowerCase()),
          )
        : undefined,
    [pinsLead, pinsFailed, pins.data, query],
  );
  const conversations = useMemo(
    () =>
      pinned
        ? (pins.data?.conversations ?? []).filter((row) =>
            (row.title ?? '').toLocaleLowerCase().includes(query.toLocaleLowerCase()),
          )
        : (listing.data?.pages.flatMap((page) => page.conversations) ?? []),
    [pinned, pins.data, listing.data, query],
  );
  const scrollKey = useMemo(
    () =>
      JSON.stringify({
        pinned,
        query,
        sort,
        archived: pinned ? false : archived,
        tags: pinned ? [] : tags,
        facets: pinned ? undefined : facets,
      }),
    [archived, facets, pinned, query, sort, tags],
  );
  const loadMore = useCallback(() => {
    if (
      pinned ||
      suspended ||
      listing.isFetchingNextPage ||
      listing.isError ||
      !listing.hasNextPage
    ) {
      return;
    }
    void listing.fetchNextPage({ cancelRefetch: false });
  }, [listing, pinned, suspended]);
  const retry = useCallback(() => {
    if (pinned) {
      void pins.refetch();
      return;
    }
    if (pinsFailed) {
      void pins.refetch();
    }
    if (nextPageFailedRef.current) {
      void listing.fetchNextPage({ cancelRefetch: false });
      return;
    }
    if (listing.isError || !pinsFailed) {
      void listing.refetch();
    }
  }, [listing, pinned, pins, pinsFailed]);
  const { startNewChat } = useNewChat();

  return (
    <section className="flex h-full min-h-0 flex-col" aria-label={localize('com_ui_chats')}>
      <WorkspaceSearch>
        <div className="min-w-0 flex-1">
          <FilterInput
            inputId={searchId}
            label={localize('com_nav_search_placeholder')}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
      </WorkspaceSearch>
      <WorkspaceActions>
        <TooltipAnchor
          description={localize('com_ui_new_chat')}
          side="bottom"
          render={
            <Button
              variant="ghost"
              size="icon"
              className="size-8 shrink-0"
              aria-label={localize('com_ui_new_chat')}
              onClick={startNewChat}
            >
              <Plus className="size-4" aria-hidden="true" />
            </Button>
          }
        />
      </WorkspaceActions>
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <div className="flex items-center gap-2" role="group" aria-label={localize('com_ui_chats')}>
          <Button
            variant="outline-toggle"
            size="compact"
            aria-pressed={!pinned}
            onClick={() => setPinned(false)}
          >
            {localize('com_ui_all_proper')}
          </Button>
          <Button
            variant="outline-toggle"
            size="compact"
            aria-pressed={pinned}
            onClick={() => setPinned(true)}
          >
            {localize('com_ui_pinned')}
          </Button>
          <Button asChild variant="outline-toggle" size="compact">
            <Link to="/projects">
              <Folder className="size-3.5" aria-hidden="true" />
              {localize('com_ui_projects')}
            </Link>
          </Button>
        </div>
        {!pinned && <ChatFilterMenu />}
      </div>
      <ChatList
        conversations={conversations}
        sort={sort}
        isLoading={pinned ? pins.isLoading : listing.isLoading}
        isFetchingNextPage={!pinned && listing.isFetchingNextPage}
        hasNextPage={!pinned && !suspended && listing.hasNextPage === true}
        isError={pinned ? pins.isError : listing.isError || pinsFailed}
        suspended={suspended}
        query={query}
        pinnedConversations={leadingPins}
        onClearSearch={() => setSearch('')}
        scrollKey={scrollKey}
        onLoadMore={loadMore}
        onRetry={retry}
      />
    </section>
  );
}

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
import { PROJECTS_PATH } from '~/components/Projects/links';
import useNewChat from '~/hooks/Conversations/useNewChat';
import ChatList from './ChatList';

export default function Chats() {
  const localize = useLocalize();
  const { isAuthenticated } = useAuthContext();
  useTitleGeneration(isAuthenticated);
  useFreshLocalDay();
  const searchId = useId();
  const [search, setSearch] = useState('');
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
    { enabled: isAuthenticated },
  );
  /* The list leads with the pins under their own heading, unless a search or filter narrows
     it: the pinned query knows nothing of search, tags, archive or facets, so pins then come
     from the server's own results and sort with the rest. */
  const filtered =
    query !== '' ||
    archived ||
    tags.length > 0 ||
    Object.values(facets).some((value) => value !== undefined);
  const pinsLead = !filtered;
  const pins = usePinnedConversationsQuery({ enabled: isAuthenticated && pinsLead });
  const suspended = search.trim() !== query || listing.isPreviousData === true;
  /** A cursor page that failed has to be requested again. Refetching the pages
   *  already on screen would drop that cursor and can loop. The fetching flag
   *  is already clear on the render that reports the error, so the kind of
   *  request is remembered from the render before it. */
  const sawNextPageRef = useRef(false);
  const nextPageFailedRef = useRef(false);
  if (listing.isFetchingNextPage) {
    sawNextPageRef.current = true;
  }
  if (listing.isError) {
    if (sawNextPageRef.current) {
      nextPageFailedRef.current = true;
    }
  } else if (!listing.isFetching && !listing.isFetchingNextPage) {
    sawNextPageRef.current = false;
    nextPageFailedRef.current = false;
  }
  /** Pins that could not be fetched leave the listing as the only source of them: they then
   *  stay in their date groups, and Retry asks for the pins again too. */
  const pinsFailed = pinsLead && pins.isError;
  const leadingPins = pinsLead && !pinsFailed ? (pins.data?.conversations ?? []) : undefined;
  const conversations = useMemo(
    () => listing.data?.pages.flatMap((page) => page.conversations) ?? [],
    [listing.data],
  );
  const scrollKey = useMemo(
    () => JSON.stringify({ query, sort, archived, tags, facets }),
    [archived, facets, query, sort, tags],
  );
  const loadMore = useCallback(() => {
    if (suspended || listing.isFetchingNextPage || listing.isError || !listing.hasNextPage) {
      return;
    }
    void listing.fetchNextPage({ cancelRefetch: false });
  }, [listing, suspended]);
  const retry = useCallback(() => {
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
  }, [listing, pins, pinsFailed]);
  const { startNewChat } = useNewChat();

  return (
    <section className="flex h-full min-h-0 flex-col" aria-label={localize('com_ui_chats')}>
      <WorkspaceSearch>
        <div role="search" className="flex min-w-0 flex-1 items-center gap-2">
          <ChatFilterMenu field />
          <div className="min-w-0 flex-1">
            <FilterInput
              inputId={searchId}
              label={localize('com_nav_search_placeholder')}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
        </div>
      </WorkspaceSearch>
      <WorkspaceActions>
        <TooltipAnchor
          description={localize('com_ui_projects')}
          side="bottom"
          render={
            <Button
              asChild
              variant="ghost"
              size="icon"
              className="size-8 shrink-0"
              aria-label={localize('com_ui_projects')}
            >
              <Link to={PROJECTS_PATH}>
                <Folder className="size-4" aria-hidden="true" />
              </Link>
            </Button>
          }
        />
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
      <ChatList
        conversations={conversations}
        sort={sort}
        isLoading={listing.isLoading}
        isFetchingNextPage={listing.isFetchingNextPage}
        hasNextPage={!suspended && listing.hasNextPage === true}
        isError={listing.isError || pinsFailed}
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

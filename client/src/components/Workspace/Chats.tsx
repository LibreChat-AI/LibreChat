import { useCallback, useId, useMemo, useRef, useState } from 'react';
import { Pin, Link2, Archive } from 'lucide-react';
import { useAtom, useAtomValue, useSetAtom } from 'jotai';
import { FilterInput, SectionIcons } from '@librechat/client';
import type { LucideIcon } from 'lucide-react';
import type { ChatTab } from '~/components/Conversations/chatFilters';
import {
  chatTabAtom,
  chatSortAtom,
  chatFilterTagsAtom,
  chatFilterStatusAtom,
  setChatFilterStatusAtom,
} from '~/components/Conversations/chatFilters';
import { chatFacetParamsAtom, useFreshLocalDay } from '~/components/Conversations/facets';
import { useSearchEnabledStatus } from '~/hooks/Nav/useSidebarReadiness';
import ChatFilterMenu from '~/components/Conversations/ChatFilterMenu';
import useConversationTitles from '~/hooks/Conversations/useTitles';
import { useLocalize, useAuthContext, useDebounce } from '~/hooks';
import { WorkspaceActions, WorkspaceSearch } from './presentation';
import { useConversationsInfiniteQuery } from '~/data-provider';
import useNewChat from '~/hooks/Conversations/useNewChat';
import CreateButton from './CreateButton';
import WorkspaceTabs from './Tabs';
import ChatList from './ChatList';

/* A phone has just the room for the names. */
const tabIcon = (Icon: LucideIcon) => (
  <Icon className="size-4 shrink-0 max-md:hidden" aria-hidden="true" />
);

export default function Chats() {
  const localize = useLocalize();
  const { isAuthenticated } = useAuthContext();
  useConversationTitles(isAuthenticated);
  useFreshLocalDay();
  /** The server searches chats, and only where the deployment has set that up. */
  const canSearch = useSearchEnabledStatus() !== 'disabled';
  const searchId = useId();
  const [search, setSearch] = useState('');
  const typed = canSearch ? search.trim() : '';
  const query = useDebounce(typed, 250);
  const sort = useAtomValue(chatSortAtom);
  const archived = useAtomValue(chatFilterStatusAtom) === 'archived';
  const setStatus = useSetAtom(setChatFilterStatusAtom);
  const [view, setView] = useAtom(chatTabAtom);
  const tab: ChatTab = archived ? 'archived' : view;
  const tags = useAtomValue(chatFilterTagsAtom);
  const facets = useAtomValue(chatFacetParamsAtom);
  const listing = useConversationsInfiniteQuery(
    {
      search: query || undefined,
      isArchived: archived || undefined,
      pinned: tab === 'pinned' || undefined,
      sortBy: sort.field,
      sortDirection: sort.direction,
      tags: tags.length ? tags : undefined,
      ...facets,
      sharedOnly: tab === 'shared' || facets.sharedOnly,
    },
    { enabled: isAuthenticated },
  );
  const selectTab = useCallback(
    (next: ChatTab) => {
      setStatus(next === 'archived' ? 'archived' : 'active');
      if (next !== 'archived') {
        setView(next);
      }
    },
    [setStatus, setView],
  );
  const suspended = typed !== query || listing.isPreviousData === true;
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
  const conversations = useMemo(
    () => listing.data?.pages.flatMap((page) => page.conversations) ?? [],
    [listing.data],
  );
  const scrollKey = useMemo(
    () => JSON.stringify({ query, sort, tab, tags, facets }),
    [facets, query, sort, tab, tags],
  );
  const loadMore = useCallback(() => {
    if (suspended || listing.isFetchingNextPage || listing.isError || !listing.hasNextPage) {
      return;
    }
    void listing.fetchNextPage({ cancelRefetch: false });
  }, [listing, suspended]);
  const retry = useCallback(() => {
    if (nextPageFailedRef.current) {
      void listing.fetchNextPage({ cancelRefetch: false });
      return;
    }
    void listing.refetch();
  }, [listing]);
  const { startNewChat } = useNewChat();

  return (
    <section className="flex h-full min-h-0 flex-col" aria-label={localize('com_ui_chats')}>
      <WorkspaceSearch>
        <div role="search" className="flex min-w-0 flex-1 items-center gap-2">
          <ChatFilterMenu surface="page" />
          {canSearch && (
            <div className="min-w-0 flex-1">
              <FilterInput
                inputId={searchId}
                label={localize('com_ui_search_chats')}
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                resultCount={
                  suspended || listing.isLoading || listing.isError
                    ? undefined
                    : conversations.length
                }
                hasMoreResults={listing.hasNextPage === true}
              />
            </div>
          )}
        </div>
      </WorkspaceSearch>
      <WorkspaceActions>
        <CreateButton label={localize('com_ui_new_chat')} onClick={startNewChat} />
      </WorkspaceActions>
      <WorkspaceTabs
        label={localize('com_ui_chats')}
        tabs={[
          { id: 'all', label: localize('com_ui_all_proper'), icon: tabIcon(SectionIcons.chats) },
          { id: 'pinned', label: localize('com_ui_pinned'), icon: tabIcon(Pin) },
          { id: 'shared', label: localize('com_ui_shared'), icon: tabIcon(Link2) },
          { id: 'archived', label: localize('com_ui_archived'), icon: tabIcon(Archive) },
        ]}
        selected={tab}
        onSelect={selectTab}
      >
        <ChatList
          conversations={conversations}
          sort={sort}
          tab={tab}
          isLoading={listing.isLoading}
          isFetching={listing.isFetching}
          isFetchingNextPage={listing.isFetchingNextPage}
          hasNextPage={!suspended && listing.hasNextPage === true}
          isError={listing.isError}
          error={listing.error}
          suspended={suspended}
          query={query}
          scrollKey={scrollKey}
          onLoadMore={loadMore}
          onRetry={retry}
        />
      </WorkspaceTabs>
    </section>
  );
}

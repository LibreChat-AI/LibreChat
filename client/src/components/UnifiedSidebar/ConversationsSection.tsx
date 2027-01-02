import { useCallback, useEffect, useState, useMemo, memo, useRef } from 'react';
import { useAtomValue } from 'jotai';
import { Shimmer, Spinner } from '@librechat/client';
import { SIDE_CHAT_PANE } from '@librechat/chat/react';
import { useRecoilCallback, useRecoilValue } from 'recoil';
import type { ConversationListResponse, TConversation } from 'librechat-data-provider';
import type { InfiniteQueryObserverResult } from '@tanstack/react-query';
import type { List } from 'react-virtualized';
import type { TitleAppliedHandler } from '~/data-provider/SSE/queries';
import {
  useProjectsInfiniteQuery,
  useConversationsInfiniteQuery,
  usePinnedConversationsQuery,
  useTitleGeneration,
} from '~/data-provider';
import {
  chatFilterTagsAtom,
  chatSortAtom,
  isArchivedChatViewAtom,
  showProjectChatsAtom,
} from '~/components/Conversations/chatFilters';
import {
  useLocalize,
  useAuthContext,
  useLocalStorage,
  useNavScrolling,
  useProjectsAccess,
} from '~/hooks';
import { useRoleInitialPending, useSearchEnabledStatus } from '~/hooks/Nav/useSidebarReadiness';
import { chatFacetParamsAtom, useFreshLocalDay } from '~/components/Conversations/facets';
import ProjectsSection from '~/components/Conversations/ProjectsSection';
import useLoadFailure, { useStaleFailure } from '~/hooks/useLoadFailure';
import { useSignedInTransport } from '~/Providers/ChatTransportContext';
import ChatFilterMenu from '~/components/Conversations/ChatFilterMenu';
import PinnedSection from '~/components/Conversations/PinnedSection';
import ProjectNamesProvider from '~/Providers/ProjectNamesContext';
import EdgeFades, { fadeInset } from '~/components/ui/EdgeFades';
import { listedProjects } from '~/data-provider/Projects/lists';
import useDrawerViewport from '~/hooks/Nav/useDrawerViewport';
import useSidebarToggle from '~/hooks/Nav/useSidebarToggle';
import { Conversations } from '~/components/Conversations';
import { cn, collectPinnedConversations } from '~/utils';
import SearchBar from '~/components/Nav/SearchBar';
import store from '~/store';

const chatsHeaderTrailing = <ChatFilterMenu />;

const ConversationsSection = memo(() => {
  const localize = useLocalize();
  const isSmallScreen = useDrawerViewport();
  const { setSidebarOpen } = useSidebarToggle();
  const { isAuthenticated } = useAuthContext();
  const applyToOpenChat = useRecoilCallback(
    ({ set }) =>
      ((conversationId, titleState) => {
        if (typeof store.conversationByIndex !== 'function') {
          return;
        }
        const merge = (current: TConversation | null): TConversation | null => {
          if (current?.conversationId !== conversationId) {
            return current;
          }
          if (
            current.titleSetByUser === true &&
            (titleState.titleSetByUser !== true ||
              (current.titleRevision ?? 0) > (titleState.titleRevision ?? 0))
          ) {
            return current;
          }
          return { ...current, ...titleState };
        };
        set(store.conversationByIndex(0), merge);
        set(store.conversationByIndex(SIDE_CHAT_PANE), merge);
      }) satisfies TitleAppliedHandler,
    [],
  );
  useTitleGeneration(isAuthenticated, useSignedInTransport(), applyToOpenChat);

  const [isChatsExpanded, setIsChatsExpanded] = useLocalStorage('chatsExpanded', true);

  const tags = useAtomValue(chatFilterTagsAtom);
  const sort = useAtomValue(chatSortAtom);
  const isArchivedView = useAtomValue(isArchivedChatViewAtom);
  const showProjectChats = useAtomValue(showProjectChatsAtom);
  /** Date, endpoint and attachment facets, already shaped as list parameters. */
  const facetParams = useAtomValue(chatFacetParamsAtom);
  /** Keeps the date facets' midnight anchor advancing while the list is mounted. */
  useFreshLocalDay();
  const search = useRecoilValue(store.search);
  const searchEnabledStatus = useSearchEnabledStatus();
  /** Settled only once the role has loaded, so an allowed account keeps today's first list
   *  query instead of fetching every chat and then again without its project chats. */
  const projects = useProjectsAccess();
  const projectsOff = projects.loaded && !projects.canUse;
  const rolePending = useRoleInitialPending();
  /** The same projects ProjectsSection reads, so an empty Chats list can tell "every
   *  chat lives under a project" from "this account has nothing yet". Shared key, so
   *  this costs no second request. */
  const {
    data: projectsData,
    isLoading: projectsLoading,
    isFetching: projectsFetching,
    isSuccess: projectsLoaded,
    isError: projectsFailed,
  } = useProjectsInfiniteQuery(
    { sortBy: 'lastConversationAt', sortDirection: 'desc', limit: 25 },
    { enabled: isAuthenticated, staleTime: 30000, cacheTime: 300000 },
  );
  const isProjectsPending =
    !projectsOff &&
    (rolePending ||
      (projects.canUse &&
        projectsLoading === true &&
        projectsFetching !== false &&
        !projectsLoaded &&
        !projectsFailed));
  /** Only a loaded, empty project list proves the account has nothing yet. While the
   *  projects are loading or failed to load, an empty Chats list claims no more than
   *  that nothing sits outside a project. */
  const hasProjects = !projectsOff && (!projectsLoaded || listedProjects(projectsData).length > 0);
  /** By default each project chat shows only under its project. Turning the preference on
   *  lists it under Chats too, badged with its folder, for users who look for recent work
   *  there first. Search and the archived view stay whole either way: both are places the user
   *  goes to find something, and a project chat that appears in neither list nor result
   *  would have no way back. So does a list whose projects failed to load, which would
   *  otherwise hide every project chat behind a section that cannot show them, and so does
   *  a role without Chat Projects, which has no section at all. */
  const scopeToUnassigned =
    !projectsOff &&
    !showProjectChats &&
    !isArchivedView &&
    !search.debouncedQuery &&
    !(projectsFailed && projectsData == null);

  const convoParams = useMemo(
    () => ({
      /** Omitted rather than `false`: the parameter's absence is what the server reads
       *  as "not archived", and a stray `isArchived=false` would key a third cache. */
      isArchived: isArchivedView ? true : undefined,
      sortBy: sort.field,
      sortDirection: sort.direction,
      tags: tags.length === 0 ? undefined : tags,
      search: search.debouncedQuery || undefined,
      projectId: scopeToUnassigned ? 'unassigned' : undefined,
      ...facetParams,
    }),
    [
      isArchivedView,
      sort.field,
      sort.direction,
      tags,
      search.debouncedQuery,
      scopeToUnassigned,
      facetParams,
    ],
  );
  const convoScope = JSON.stringify(convoParams);
  const convoQuery = useConversationsInfiniteQuery(convoParams, {
    enabled: isAuthenticated,
    staleTime: 30000,
    cacheTime: 300000,
  });
  const {
    data,
    fetchNextPage,
    isFetchingNextPage,
    isLoading,
    isFetching,
    isPreviousData,
    isError,
    refetch,
  } = convoQuery;
  const convoLoadFailure = useLoadFailure(convoQuery, convoScope);
  const convoStaleFailure = useStaleFailure(convoQuery, convoScope);
  const convoFailure = convoLoadFailure ?? convoStaleFailure;

  const computedHasNextPage = useMemo(() => {
    if (data?.pages && data.pages.length > 0) {
      const lastPage: ConversationListResponse = data.pages[data.pages.length - 1];
      return lastPage.nextCursor !== null;
    }
    return false;
  }, [data?.pages]);

  const conversationsRef = useRef<List | null>(null);

  const { moveToTop } = useNavScrolling<ConversationListResponse>({
    fetchNextPage: async (options?) => {
      if (computedHasNextPage) {
        return fetchNextPage(options);
      }
      return Promise.resolve({} as InfiniteQueryObserverResult<ConversationListResponse, unknown>);
    },
    isFetchingNext: isFetchingNextPage,
  });

  const conversations = useMemo(() => {
    return data ? data.pages.flatMap((page) => page.conversations) : [];
  }, [data]);

  /** Pins are fetched on their own so one older than the first page of the chats list
   * still shows on first paint, instead of appearing only once that list scrolls to it.
   * The Chats filters are deliberately not passed: they narrow that list alone. */
  const {
    data: pinnedData,
    isSuccess: isPinnedFetched,
    isFetching: isPinnedFetching,
    dataUpdatedAt: pinnedUpdatedAt,
  } = usePinnedConversationsQuery({ enabled: isAuthenticated });
  const isPinnedComplete = isPinnedFetched && !isPinnedFetching;

  /* `groupConversations` strips pins from the chats groups. A failed
     refetch keeps the previous dedicated result, so merge in pins from the
     live chats cache rather than hiding a newly pinned row — but only while that
     cache holds the same unarchived chats this section shows. */
  const pinnedConversations = useMemo(
    () =>
      collectPinnedConversations(pinnedData?.conversations, isArchivedView ? [] : conversations),
    [pinnedData?.conversations, conversations, isArchivedView],
  );

  /**
   * Selecting a conversation is the most common close path — it must take
   * the animated route or the drawer stalls on the new conversation's
   * commit before it starts sliding. `afterSlide` carries that navigation:
   * run synchronously it would flush the conversation switch in the tap's
   * task and stall the slide anyway; deferred, it lands mid-slide. Desktop
   * runs it immediately (nothing slides).
   */
  const toggleNav = useCallback(
    (afterSlide?: () => void) => {
      if (isSmallScreen) {
        setSidebarOpen(false, afterSlide);
        return;
      }
      afterSlide?.();
    },
    [isSmallScreen, setSidebarOpen],
  );

  const loadMoreConversations = useCallback(() => {
    if (isFetchingNextPage || !computedHasNextPage) {
      return;
    }
    void fetchNextPage();
  }, [isFetchingNextPage, computedHasNextPage, fetchNextPage]);

  const retryConversations = useCallback(() => {
    if (convoFailure) {
      convoFailure.retry();
    } else {
      void refetch({ cancelRefetch: false });
    }
  }, [convoFailure, refetch]);

  const isSearchLoading =
    search.isTyping ||
    (!!search.query && (isLoading || (isFetching && conversations.length === 0)));

  /** Pinned, Projects and Chats share one scroll container so the sidebar scrolls
   *  as a single surface: the chats list is virtualized against this viewport
   *  rather than scrolling inside a pane of its own. */
  const [scrollViewport, setScrollViewport] = useState<HTMLDivElement | null>(null);
  const [scrollContent, setScrollContent] = useState<HTMLDivElement | null>(null);

  /** Searching replaces what the surface holds: Projects and Pinned leave and
   *  the chats become results. A scroll position kept from the previous
   *  contents would open those results partway down whenever they are long
   *  enough for the browser not to clamp it, so the surface returns to the top
   *  whenever it changes what it is showing. */
  const isSearching = Boolean(search.query);
  useEffect(() => {
    if (scrollViewport) {
      scrollViewport.scrollTop = 0;
    }
  }, [isSearching, scrollViewport]);

  const isDesktopSearchPending = !isSmallScreen && searchEnabledStatus === 'pending';

  return (
    <ProjectNamesProvider data={projectsData} isPending={!projectsLoaded && !projectsFailed}>
      <div
        className="flex h-full min-h-0 flex-col overflow-hidden pb-3"
        role="region"
        aria-label={localize('com_ui_chats')}
      >
        {/* Wait for desktop search availability before mounting the stacked SearchBar and
          scroll pane so enabling search never pushes the list +36px down and disabling
          search never collapses an empty spacer. All queries above still fetch in parallel. */}
        {isDesktopSearchPending ? (
          <div
            className="text-text-primary flex min-h-0 flex-1 items-center justify-center"
            role="status"
            aria-busy="true"
            data-testid="convo-section-loading"
          >
            <Spinner className="m-0" />
            <Shimmer className="ms-2">{localize('com_ui_loading')}</Shimmer>
          </div>
        ) : (
          <>
            {/* The search field owns this row alone; filtering and ordering moved beside the
              Chats heading, where the list they act on is labelled. On mobile the field
              itself lives in the drawer's bottom bar, within thumb reach. */}
            {!isSmallScreen && searchEnabledStatus === 'enabled' && (
              <div className="flex items-center px-3 pt-2">
                <SearchBar isSmallScreen={isSmallScreen} />
              </div>
            )}
            <div className="relative flex min-h-0 flex-1 flex-col">
              <div
                ref={setScrollViewport}
                className={cn(
                  'min-h-0 flex-1 scrollbar-gutter-stable overflow-x-hidden overflow-y-auto',
                  fadeInset,
                  /* Each section opens with its own `pt-3`, so the first header sits the same
                     distance from the top as every other header; any inset here would stack on it. The region
                     adds none either, so that header lines up with the first icon of the rail. */
                  'pt-0',
                )}
              >
                {/* `min-h-full` keeps the sections filling a tall sidebar, so the chats
                list still claims the space below them when there is little to show. */}
                <div ref={setScrollContent} className="flex min-h-full flex-col">
                  {!search.query && (
                    <PinnedSection
                      conversations={pinnedConversations}
                      toggleNav={toggleNav}
                      isSmallScreen={isSmallScreen}
                      /* Only a successful drain proves the list is whole: a failed later
                     page still publishes partial data and stops fetching. The Chats filters
                     never reach this query, so nothing else can truncate it. */
                      membershipComplete={isPinnedComplete}
                      /* When that drain last ran, which decides whether it is current
                     enough to prune the stored order against. */
                      membershipUpdatedAt={pinnedUpdatedAt}
                    />
                  )}
                  {!search.query && !projectsOff && (
                    <ProjectsSection toggleNav={toggleNav} isAuthenticated={isAuthenticated} />
                  )}
                  <Conversations
                    conversations={conversations}
                    moveToTop={moveToTop}
                    toggleNav={toggleNav}
                    containerRef={conversationsRef}
                    loadMoreConversations={loadMoreConversations}
                    isLoading={isFetchingNextPage || isLoading}
                    isSearchLoading={isSearchLoading || isPreviousData}
                    isChatsExpanded={isChatsExpanded}
                    setIsChatsExpanded={setIsChatsExpanded}
                    hasNextPage={computedHasNextPage}
                    isError={isError}
                    failure={convoFailure}
                    onRetry={retryConversations}
                    chatsHeaderTrailing={chatsHeaderTrailing}
                    accountHasProjects={scopeToUnassigned && hasProjects}
                    isProjectsPending={isProjectsPending}
                    scrollViewport={scrollViewport}
                    scrollContent={scrollContent}
                  />
                </div>
              </div>
              <EdgeFades surface="sidebar" />
            </div>
          </>
        )}
      </div>
    </ProjectNamesProvider>
  );
});

ConversationsSection.displayName = 'ConversationsSection';

export default ConversationsSection;

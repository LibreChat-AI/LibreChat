import { useCallback, useId, useMemo, useRef, useState } from 'react';
import { Plus } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { Button, FilterInput } from '@librechat/client';
import { atom, useAtom, useAtomValue, useSetAtom } from 'jotai';
import {
  chatSortAtom,
  chatFilterTagsAtom,
  chatFilterStatusAtom,
  setChatFilterStatusAtom,
} from '~/components/Conversations/chatFilters';
import { chatFacetParamsAtom, useFreshLocalDay } from '~/components/Conversations/facets';
import { useLocalize, useAuthContext, useDebounce, useProjectsAccess } from '~/hooks';
import { useConversationsInfiniteQuery, useTitleGeneration } from '~/data-provider';
import ProjectCreateDialog from '~/components/Projects/ProjectCreateDialog';
import ChatFilterMenu from '~/components/Conversations/ChatFilterMenu';
import { WorkspaceActions, WorkspaceSearch } from './presentation';
import useNewChat from '~/hooks/Conversations/useNewChat';
import { projectPath } from '~/components/Projects/links';
import WorkspaceTabs from './Tabs';
import ChatList from './ChatList';

export type ChatTab = 'all' | 'pinned' | 'shared' | 'archived';

/** The tab beside the archive, kept for the session like the archive view itself. Archived is
 *  read from the shared status, which also tells each row to offer restoring. */
const chatTabAtom = atom<Exclude<ChatTab, 'archived'>>('all');

export default function Chats() {
  const localize = useLocalize();
  const { isAuthenticated } = useAuthContext();
  useTitleGeneration(isAuthenticated);
  useFreshLocalDay();
  const searchId = useId();
  const navigate = useNavigate();
  const { canCreate: canCreateProject } = useProjectsAccess();
  const [creatingProject, setCreatingProject] = useState(false);
  const [search, setSearch] = useState('');
  const query = useDebounce(search.trim(), 250);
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
          <ChatFilterMenu field status={false} />
          <div className="min-w-0 flex-1">
            <FilterInput
              inputId={searchId}
              size="default"
              label={localize('com_ui_search_chats')}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
        </div>
      </WorkspaceSearch>
      <WorkspaceActions>
        {canCreateProject && (
          /* The phone's bar keeps room for the one action the page is for. */
          <Button
            variant="outline-toggle"
            className="max-md:hidden"
            onClick={() => setCreatingProject(true)}
          >
            {localize('com_ui_new_project')}
          </Button>
        )}
        <Button onClick={startNewChat}>
          <Plus className="size-4" aria-hidden="true" />
          {localize('com_ui_new_chat')}
        </Button>
      </WorkspaceActions>
      {canCreateProject && (
        <ProjectCreateDialog
          open={creatingProject}
          onOpenChange={setCreatingProject}
          onCreated={(project) => navigate(projectPath(project._id))}
        />
      )}
      <WorkspaceTabs
        label={localize('com_ui_chats')}
        tabs={[
          { id: 'all', label: localize('com_ui_all_proper') },
          { id: 'pinned', label: localize('com_ui_pinned') },
          { id: 'shared', label: localize('com_ui_shared') },
          { id: 'archived', label: localize('com_ui_archived') },
        ]}
        selected={tab}
        onSelect={selectTab}
      >
        <ChatList
          conversations={conversations}
          sort={sort}
          tab={tab}
          isLoading={listing.isLoading}
          isFetchingNextPage={listing.isFetchingNextPage}
          hasNextPage={!suspended && listing.hasNextPage === true}
          isError={listing.isError}
          suspended={suspended}
          query={query}
          onClearSearch={() => setSearch('')}
          scrollKey={scrollKey}
          onLoadMore={loadMore}
          onRetry={retry}
        />
      </WorkspaceTabs>
    </section>
  );
}

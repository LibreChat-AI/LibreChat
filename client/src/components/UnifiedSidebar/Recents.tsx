import { memo, useEffect, useMemo } from 'react';
import { useDrop } from 'react-dnd';
import { useNavigate } from 'react-router-dom';
import { MessageSquareOff } from 'lucide-react';
import { useAtomValue, useSetAtom } from 'jotai';
import { Button, Skeleton, EmptyState } from '@librechat/client';
import type { MouseEvent } from 'react';
import type { ConversationDragItem } from '~/components/Conversations/dnd';
import {
  chatTabAtom,
  DEFAULT_CHAT_SORT,
  chatFilterTagsAtom,
  setChatFilterStatusAtom,
} from '~/components/Conversations/chatFilters';
import {
  CONVERSATION_DRAG_TYPE,
  markExternalHover,
  useUnpinDroppedConversation,
} from '~/components/Conversations/dnd';
import {
  useFreshLocalDay,
  chatFacetParamsAtom,
  facetFilterCountAtom,
} from '~/components/Conversations/facets';
import {
  useActiveJobs,
  usePinnedConversationsQuery,
  useConversationsInfiniteQuery,
} from '~/data-provider';
import { runningChats, waitingChats, besideChats } from '~/components/Conversations/running';
import useLoadFailure, { retryAction, useStaleFailure } from '~/hooks/useLoadFailure';
import { collectPinnedConversations, groupConversations } from '~/utils';
import { useAskBeforeLeaving } from '~/components/Workspace/Page/guard';
import ChatFilterMenu from '~/components/Conversations/ChatFilterMenu';
import { useLocalize, useAuthContext, useLocalStorage } from '~/hooks';
import SectionHeader from '~/components/Conversations/SectionHeader';
import PinnedSection from '~/components/Conversations/PinnedSection';
import GuardedLink from '~/components/Workspace/Page/GuardedLink';
import useDrawerViewport from '~/hooks/Nav/useDrawerViewport';
import { isPlainClick } from '~/components/Projects/links';
import useLeaveDrawer from '~/hooks/Nav/useLeaveDrawer';
import { ErrorCard, Collapse } from '~/components/ui';
import Convo from '~/components/Conversations/Convo';
import { DEFAULT_PANEL } from '~/Providers';

/** How many chats the menu lists before it sends the reader to the page with all of them. A
 *  matter of the menu's height beside its other entries, not of the deployment. */
const SHOWN = 12;
/** One page, so that a refresh of the menu never asks for more than it shows. */
const PAGE_SIZE = 25;
/** Pinned chats take places on a page, so a short list asks for more, but not without an end. */
const MAX_PAGES = 4;
const SKELETONS = 6;

const ALL_CHATS = `/workspace/${DEFAULT_PANEL}`;

const noop = () => undefined;
const filter = <ChatFilterMenu surface="recents" />;

/**
 * The chats in the menu of the page layout, where the full list is a page of its own: the pinned
 * ones and the latest others, with the way to the rest. Always active chats, newest first. The
 * page's tabs and order are its own, and the filters are shared with it, so "View all" opens on
 * the same narrowed list.
 */
function Recents() {
  const localize = useLocalize();
  const navigate = useNavigate();
  const leave = useLeaveDrawer();
  const ask = useAskBeforeLeaving();
  const phone = useDrawerViewport();
  const { isAuthenticated } = useAuthContext();
  useFreshLocalDay();

  const [isExpanded, setIsExpanded] = useLocalStorage('recentsExpanded', true);
  const tags = useAtomValue(chatFilterTagsAtom);
  const facets = useAtomValue(chatFacetParamsAtom);
  const isNarrowed = useAtomValue(facetFilterCountAtom) > 0 || tags.length > 0;
  const setStatus = useSetAtom(setChatFilterStatusAtom);
  const setTab = useSetAtom(chatTabAtom);

  const params = {
    limit: PAGE_SIZE,
    sortBy: DEFAULT_CHAT_SORT.field,
    sortDirection: DEFAULT_CHAT_SORT.direction,
    tags: tags.length > 0 ? tags : undefined,
    ...facets,
  };
  const scope = JSON.stringify(params);
  const listing = useConversationsInfiniteQuery(params, {
    enabled: isAuthenticated,
    staleTime: 30000,
  });
  const loadFailure = useLoadFailure(listing, scope);
  const staleFailure = useStaleFailure(listing, scope);
  const listFailure = loadFailure ?? staleFailure;

  const loaded = useMemo(
    () => listing.data?.pages.flatMap((page) => page.conversations) ?? [],
    [listing.data],
  );
  const pinned = usePinnedConversationsQuery({ enabled: isAuthenticated });
  const pinnedLoadFailure = useLoadFailure(pinned, 'pinned');
  const pinnedStaleFailure = useStaleFailure(pinned, 'pinned');
  const pinnedFailure = pinnedLoadFailure ?? pinnedStaleFailure;
  /** Older pinned chats are missing above without their own request, so its failure counts too. */
  const failure = listFailure ?? pinnedFailure;
  const pinnedChats = useMemo(
    () => collectPinnedConversations(pinned.data?.conversations, loaded),
    [pinned.data?.conversations, loaded],
  );
  /** Without the pinned ones, which are listed above, and each chat once. */
  const recent = useMemo(() => groupConversations(loaded).flatMap(([, rows]) => rows), [loaded]);
  const hasMore = listing.hasNextPage === true;

  const { fetchNextPage } = listing;
  const pages = listing.data?.pages.length ?? 0;
  const isShort =
    hasMore &&
    recent.length < SHOWN &&
    /* A filter that has found nothing yet is asked to the end: only then is there no match. */
    (pages < MAX_PAGES || (isNarrowed && recent.length === 0)) &&
    !listing.isFetching &&
    !listing.isError &&
    listing.isPreviousData !== true;
  useEffect(() => {
    if (isShort) {
      void fetchNextPage({ cancelRefetch: false });
    }
    /* `pages`: an answer that comes at once leaves `isShort` as it was. */
  }, [isShort, pages, fetchNextPage]);

  const { data: jobs } = useActiveJobs();
  const running = useMemo(() => runningChats(jobs), [jobs]);
  const beside = useMemo(() => besideChats(jobs), [jobs]);
  const waiting = useMemo(() => waitingChats(jobs), [jobs]);

  /** A pinned chat dropped here becomes an ordinary one. Its project stays as it is: the list
   *  shows project chats with the rest, so nothing about a project is being asked for. */
  const unpin = useUnpinDroppedConversation();
  const [{ isOver, canDrop }, dropRef] = useDrop<
    ConversationDragItem,
    unknown,
    { isOver: boolean; canDrop: boolean }
  >({
    accept: CONVERSATION_DRAG_TYPE,
    canDrop: (item) => item.pinned === true,
    hover: markExternalHover,
    drop: unpin,
    collect: (monitor) => ({ isOver: monitor.isOver(), canDrop: monitor.canDrop() }),
  });

  const shown = recent.slice(0, SHOWN);
  const isEmpty = shown.length === 0;
  /** Both lists appear together, so that the pinned chats do not push the others down. */
  const isFirstLoad = !listFailure && ((!pinnedFailure && pinned.isLoading) || listing.isLoading);
  const isPending =
    isFirstLoad || (!listFailure && isEmpty && (isShort || listing.isFetchingNextPage));

  /** Only once the page is really left: a new tab or an answer to stay changes nothing here. */
  const showAll = (event: MouseEvent) => {
    if (!isPlainClick(event)) {
      return;
    }
    event.preventDefault();
    ask(() => {
      setStatus('active');
      setTab('all');
      leave(() => navigate(ALL_CHATS));
    });
  };

  /** Without a row there is nothing to head, unless a filter hides them or older ones are left. */
  const isHidden = !isPending && !failure && isEmpty && !isNarrowed && !hasMore;

  return (
    <div data-sidebar-recents="" className="flex flex-col">
      {!isFirstLoad && (
        <PinnedSection
          compact
          conversations={pinnedChats}
          toggleNav={leave}
          isSmallScreen={phone}
          membershipComplete={pinned.isSuccess && !pinned.isFetching}
          membershipUpdatedAt={pinned.dataUpdatedAt}
        />
      )}
      {!isHidden && (
        <section
          ref={dropRef}
          className="group/section text-text-primary flex flex-col pt-3 text-sm"
          aria-label={localize('com_ui_recent_chats')}
          aria-busy={isPending}
        >
          <SectionHeader
            title={localize('com_ui_recent_chats')}
            isExpanded={isExpanded}
            onToggle={() => setIsExpanded(!isExpanded)}
            trailing={filter}
            highlight={isOver && canDrop}
            compact
          />
          <Collapse open={isExpanded}>
            {isPending && (
              <div role="status">
                <span className="sr-only">{localize('com_ui_loading')}</span>
                {Array.from({ length: SKELETONS }, (_, index) => (
                  <div key={index} className="flex h-12 items-center gap-3 px-2 md:h-9">
                    <Skeleton className="size-5 shrink-0 rounded-full" />
                    <Skeleton className="h-3.5 w-3/5 rounded" />
                  </div>
                ))}
              </div>
            )}
            {!isPending && !isEmpty && (
              <ul className="m-0 list-none p-0">
                {shown.map((convo) => {
                  const id = convo.conversationId ?? '';
                  return (
                    <li key={id} className="list-none">
                      <Convo
                        conversation={convo}
                        retainView={noop}
                        toggleNav={leave}
                        isGenerating={running.has(id)}
                        isWorking={beside.has(id)}
                        isWaiting={waiting.has(id)}
                        compact
                        draggable
                      />
                    </li>
                  );
                })}
              </ul>
            )}
            {!isPending && !failure && isEmpty && !hasMore && (
              <div role="status">
                <EmptyState
                  size="sm"
                  icon={MessageSquareOff}
                  title={localize('com_ui_no_chats_match_filters')}
                />
              </div>
            )}
            {!isPending && failure && (
              <div className="py-1">
                <ErrorCard
                  inline={!isEmpty}
                  className="w-full"
                  message={localize('com_ui_chats_load_error')}
                  manualRetryFailed={failure.manualRetryFailed}
                  action={retryAction(failure, localize('com_ui_retry'))}
                />
              </div>
            )}
            {!isPending && (hasMore || recent.length > SHOWN) && (
              <Button
                asChild
                variant="section-action"
                size="xs"
                className="flex w-full justify-start"
              >
                <GuardedLink to={ALL_CHATS} onClick={showAll}>
                  {/* On the line of the titles above it. */}
                  <span className="ps-7.5">{localize('com_ui_view_all')}</span>
                </GuardedLink>
              </Button>
            )}
          </Collapse>
        </section>
      )}
    </div>
  );
}

export default memo(Recents);

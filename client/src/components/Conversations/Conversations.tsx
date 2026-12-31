import { useMemo, memo, type FC, useCallback, useEffect, useRef } from 'react';
import { useDrop } from 'react-dnd';
import { useAtomValue } from 'jotai';
import throttle from 'lodash/throttle';
import { useRecoilValue } from 'recoil';
import { List, CellMeasurer, CellMeasurerCache } from 'react-virtualized';
import { Shimmer, Spinner, EmptyState, useRemScale, buttonVariants } from '@librechat/client';
import { Archive, ChevronDown, MessageSquareDashed, MessageSquareOff, SearchX } from 'lucide-react';
import type { TConversation } from 'librechat-data-provider';
import type { ErrorCardAction } from '@librechat/client';
import type { LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import type { LoadFailure } from '~/hooks/useLoadFailure';
import type { ConversationDragItem } from './dnd';
import {
  isStatusGroup,
  runningChats,
  besideChats,
  waitingChats,
  splitRunningIds,
  unlistedRunningIds,
  WAITING_CHATS_GROUP,
  RUNNING_CHATS_GROUP,
  FINISHED_CHATS_GROUP,
  groupConversationsByStatus,
} from './running';
import {
  CONVERSATION_DRAG_TYPE,
  markExternalHover,
  useAssignDroppedConversation,
  useEffectiveProjectId,
  useUnpinDroppedConversation,
} from './dnd';
import {
  chatFilterCountAtom,
  chatFilterTagsAtom,
  chatSortAtom,
  isAlphabeticalSort,
  isArchivedChatViewAtom,
} from './chatFilters';
import { useLocalize, TranslationKeys, useElementSize, useOuterScrollWindow } from '~/hooks';
import { useActiveJobs, useRunningConversationsQuery } from '~/data-provider';
import useListedConversations from '~/hooks/Conversations/listed';
import useDrawerViewport from '~/hooks/Nav/useDrawerViewport';
import { ErrorCard, ListLoading } from '~/components/ui';
import { retryAction } from '~/hooks/useLoadFailure';
import { groupConversations, cn } from '~/utils';
import { facetFilterCountAtom } from './facets';
import Convo from './Convo';
import store from '~/store';

export type CellPosition = {
  columnIndex: number;
  rowIndex: number;
};

export type MeasuredCellParent = {
  invalidateCellSizeAfterRender?: ((cell: CellPosition) => void) | undefined;
  recomputeGridSize?: ((cell: CellPosition) => void) | undefined;
};

interface ConversationsProps {
  conversations: Array<TConversation | null>;
  moveToTop: () => void;
  toggleNav: () => void;
  containerRef: React.RefObject<List>;
  loadMoreConversations: () => void;
  isLoading: boolean;
  isSearchLoading: boolean;
  isChatsExpanded: boolean;
  setIsChatsExpanded: (expanded: boolean) => void;
  /** Actions for the Chats header, alongside the Projects header's own. */
  chatsHeaderTrailing?: ReactNode;
  /** Whether another page exists, so an empty list can be told apart from an unpaged one. */
  hasNextPage?: boolean;
  /** Whether the initial conversations request failed without usable rows. */
  isError?: boolean;
  /** Shared load or next-page failure from the query owner. */
  failure?: LoadFailure | null;
  /** Re-run the conversations request from the error state. */
  onRetry?: () => void;
  /** The sidebar's single scroll viewport: the list is windowed by it rather than
   *  scrolling on its own, so the sections above it scroll with the chats. */
  scrollViewport: HTMLElement | null;
  /** Wrapper around everything inside that viewport, whose height changes when a
   *  section above the list expands or collapses. */
  scrollContent: HTMLElement | null;
  /** The account holds projects, rendered above this list. The Chats section asks for
   *  chats that belong to no project, so its emptiness then means "everything is filed"
   *  rather than "the account has nothing". */
  accountHasProjects?: boolean;
  /** The initial projects list is still loading, so an empty unassigned list cannot yet
   *  distinguish an empty account from an account whose chats all live in projects. */
  isProjectsPending?: boolean;
}

interface MeasuredRowProps {
  cache: CellMeasurerCache;
  rowKey: string;
  parent: MeasuredCellParent;
  index: number;
  style: React.CSSProperties;
  children: React.ReactNode;
}

/** Reusable wrapper for virtualized row measurement.
 *  The List renders role="grid" over a role="rowgroup" container, so each row carries the
 *  row/gridcell roles those parents require of their children. */
const MeasuredRow: FC<MeasuredRowProps> = memo(
  ({ cache, rowKey, parent, index, style, children }) => (
    <CellMeasurer cache={cache} columnIndex={0} key={rowKey} parent={parent} rowIndex={index}>
      {({ registerChild }) => (
        <div
          ref={registerChild as React.LegacyRef<HTMLDivElement>}
          style={style}
          className="px-3"
          data-testid="convo-list-row"
          role="row"
        >
          <div role="gridcell" className="flow-root">
            {children}
          </div>
        </div>
      )}
    </CellMeasurer>
  ),
);

MeasuredRow.displayName = 'MeasuredRow';

interface ChatsHeaderProps {
  isExpanded: boolean;
  onToggle: () => void;
  /** Section-scoped actions, mirroring the Projects header. */
  trailing?: ReactNode;
  /** Drop-target affordance while a project conversation is dragged over the section. */
  highlight?: boolean;
}

/** Collapsible header for the Chats section */
const ChatsHeader: FC<ChatsHeaderProps> = memo(({ isExpanded, onToggle, trailing, highlight }) => {
  const localize = useLocalize();

  return (
    <div
      className={cn(
        'flex h-8 w-full items-center pe-1',
        highlight && 'bg-surface-nav-selected rounded-lg',
      )}
    >
      <button
        onClick={onToggle}
        className={cn(buttonVariants({ variant: 'section-header' }), 'group min-w-0 flex-1')}
        type="button"
        aria-expanded={isExpanded}
      >
        <span className="truncate select-none">{localize('com_ui_chats')}</span>
        <span
          aria-hidden="true"
          className={cn(
            'no-touch:opacity-0 no-touch:group-hover/section:opacity-100 no-touch:group-focus-within/section:opacity-100 flex shrink-0 transition-transform duration-200 motion-reduce:transition-none',
            isExpanded ? '' : '-rotate-90 rtl:rotate-90',
          )}
        >
          <ChevronDown className="h-3 w-3" />
        </span>
      </button>
      {trailing}
    </div>
  );
});

ChatsHeader.displayName = 'ChatsHeader';

type DateLabelProps = {
  groupName: string;
  isFirst?: boolean;
  isAlphabetical?: boolean;
  /** Status groups show how many chats they hold; date groups leave this out. */
  count?: number;
};

const statusSectionLabels: Record<string, TranslationKeys> = {
  [WAITING_CHATS_GROUP]: 'com_a11y_chats_waiting_section',
  [RUNNING_CHATS_GROUP]: 'com_a11y_chats_running_section',
  [FINISHED_CHATS_GROUP]: 'com_a11y_chats_finished_section',
  com_ui_pinned: 'com_a11y_chats_pinned_section',
};

const DateLabel: FC<DateLabelProps> = memo(
  ({ groupName, isFirst, isAlphabetical = false, count }) => {
    const localize = useLocalize();
    const displayName = localize(groupName as TranslationKeys) || groupName;
    const statusLabel = statusSectionLabels[groupName] as TranslationKeys | undefined;
    let ariaLabel: string;
    if (statusLabel) {
      ariaLabel = localize(statusLabel, { count: count ?? 0 });
    } else if (isAlphabetical) {
      ariaLabel = localize('com_a11y_chats_alpha_section', { letter: displayName });
    } else {
      ariaLabel = localize('com_a11y_chats_date_section', { date: displayName });
    }
    return (
      <h2
        aria-label={ariaLabel}
        className={cn(
          'text-text-secondary ps-1 pt-0.5 text-xs',
          isFirst === true ? 'mt-0' : 'mt-1.5',
        )}
      >
        {displayName}
        {count != null && <span className="text-text-tertiary"> · {count}</span>}
      </h2>
    );
  },
);

DateLabel.displayName = 'DateLabel';

type FlattenedItem =
  | { type: 'header'; groupName: string; count?: number }
  | { type: 'convo'; convo: TConversation }
  | { type: 'loading' };

/** Baseline heights (px at 1rem = 16px) matching `Convo` (`h-12 md:h-9`),
 *  `DateLabel` (`pt-0.5 text-xs` + `mt-1.5` after first), and `ListLoading` (`mt-2 text-sm`). */
const MOBILE_CONVO_HEIGHT = 48;
const DESKTOP_CONVO_HEIGHT = 36;
const FIRST_HEADER_HEIGHT = 18;
const SUBSEQUENT_HEADER_HEIGHT = 24;
const LOADING_ROW_HEIGHT = 28;

export function estimateConversationRowHeight(
  item: FlattenedItem | undefined,
  index: number,
  convoHeight: number,
  remScale: number,
): number {
  if (item?.type === 'header') {
    const base = index === 0 ? FIRST_HEADER_HEIGHT : SUBSEQUENT_HEADER_HEIGHT;
    return Math.round(base * remScale);
  }
  if (item?.type === 'loading') {
    return Math.round(LOADING_ROW_HEIGHT * remScale);
  }
  return Math.round(convoHeight * remScale);
}

const Conversations: FC<ConversationsProps> = ({
  conversations: rawConversations,
  moveToTop,
  toggleNav,
  containerRef,
  loadMoreConversations,
  isLoading,
  isSearchLoading,
  isChatsExpanded,
  setIsChatsExpanded,
  chatsHeaderTrailing,
  hasNextPage = false,
  isError = false,
  failure,
  onRetry,
  scrollViewport,
  scrollContent,
  accountHasProjects = false,
  isProjectsPending = false,
}) => {
  const localize = useLocalize();
  const search = useRecoilValue(store.search);
  const sort = useAtomValue(chatSortAtom);
  const isArchivedView = useAtomValue(isArchivedChatViewAtom);
  const activeFilterCount = useAtomValue(chatFilterCountAtom);
  const filterTags = useAtomValue(chatFilterTagsAtom);
  /** Date, endpoint and attachment facets narrow the same list as the bookmark tags,
   *  so an empty result under either has to read as "nothing matched", not as an
   *  account with no chats in it. */
  const facetFilterCount = useAtomValue(facetFilterCountAtom);
  const narrowedCount = activeFilterCount + facetFilterCount;
  const isSmallScreen = useDrawerViewport();
  /* Dropping a chat on the Chats section makes it an ordinary chat: out of its
   * project, and unpinned. A root-list chat that is not pinned already is one,
   * so it is rejected rather than given a drop that would do nothing. */
  const assignDropped = useAssignDroppedConversation();
  const unpinDropped = useUnpinDroppedConversation();
  const effectiveProjectId = useEffectiveProjectId();
  const chatsRegionRef = useRef<HTMLDivElement>(null);
  const [{ isDropOver, canDrop }, dropRef] = useDrop<
    ConversationDragItem,
    unknown,
    { isDropOver: boolean; canDrop: boolean }
  >({
    accept: CONVERSATION_DRAG_TYPE,
    canDrop: (item) => effectiveProjectId(item) != null || item.pinned === true,
    /* Reported even when refused, so a root chat dropped back on Chats does not
     * save the shift its pointer caused on the way out of the pinned list. */
    hover: () => markExternalHover(),
    drop: (item) => {
      /* Sequenced rather than fired together, for a pinned chat that also sits
       * in a project. The pin write answers with the conversation as it stands
       * once it has run, so a pin that overlapped the project write would
       * publish a row still carrying its old `chatProjectId` into the lists the
       * assignment had just corrected. Waiting also gives a failure one shape:
       * an assignment that did not take leaves the chat pinned where it was,
       * instead of unpinning it out of a project it is still in. Each half is a
       * no-op when it already holds. */
      void assignDropped(item, null).then((filed) => {
        if (filed) {
          unpinDropped(item);
        }
      });
    },
    collect: (monitor) => ({ isDropOver: monitor.isOver(), canDrop: monitor.canDrop() }),
  });
  dropRef(chatsRegionRef);
  const convoHeight = isSmallScreen ? MOBILE_CONVO_HEIGHT : DESKTOP_CONVO_HEIGHT;
  const remScale = useRemScale();
  const { ref: listContainerRef, width: listWidth } = useElementSize<HTMLDivElement>();
  /** The list does not scroll: the sidebar's one scroll container does, and the
   *  list virtualizes against the slice of it the rows currently occupy. */
  const {
    ref: listWindowRef,
    height: windowHeight,
    scrollTop: windowScrollTop,
    isOnScreen: isListOnScreen,
  } = useOuterScrollWindow(scrollViewport, scrollContent);

  /** One element is both the width source and the window anchor; a stable
   *  callback keeps React from detaching and reattaching it every render. */
  const setListNode = useCallback(
    (node: HTMLDivElement | null) => {
      listContainerRef(node);
      listWindowRef(node);
    },
    [listContainerRef, listWindowRef],
  );

  // Fetch active job IDs for showing generation indicators
  const { data: activeJobsData } = useActiveJobs();
  const activeJobIdsRef = useRef<Set<string> | null>(null);
  const activeJobIds = useMemo(() => {
    const next = runningChats(activeJobsData);
    const previous = activeJobIdsRef.current;
    if (previous && next.size === previous.size && [...next].every((id) => previous.has(id))) {
      return previous;
    }
    activeJobIdsRef.current = next;
    return next;
  }, [activeJobsData]);
  const besideIds = useMemo(() => besideChats(activeJobsData), [activeJobsData]);
  const listedIds = useMemo(
    () => (besideIds.size ? new Set([...activeJobIds, ...besideIds]) : activeJobIds),
    [activeJobIds, besideIds],
  );
  const waitingIdsRef = useRef<ReadonlySet<string> | null>(null);
  const waitingIds = useMemo(() => {
    const next = waitingChats(activeJobsData);
    const previous = waitingIdsRef.current;
    if (previous && next.size === previous.size && [...next].every((id) => previous.has(id))) {
      return previous;
    }
    waitingIdsRef.current = next;
    return next;
  }, [activeJobsData]);

  const filteredConversations = useMemo(
    () => rawConversations.filter(Boolean) as TConversation[],
    [rawConversations],
  );

  /** The pinned section carries pins except in the archive or during search, when it is
   *  hidden. Keep matching pins in the Chats results instead of showing an empty list. */
  const includePinned = isArchivedView || !!search.query;
  const datedConversations = useMemo(
    () =>
      groupConversations(filteredConversations, {
        field: sort.field,
        direction: sort.direction,
        includePinned,
      }),
    [filteredConversations, includePinned, sort.direction, sort.field],
  );
  /** Running chats this list holds no row for — filed in a project, pinned, or past the
   *  loaded pages — join the Running group only while nothing narrows the list: a search
   *  or filter result that grew rows it did not match would stop reading as that result. */
  const isUnnarrowed =
    !search.query && !isArchivedView && filterTags.length === 0 && facetFilterCount === 0;
  const listsNewestFirst = sort.field === 'updatedAt' && sort.direction === 'desc';
  const unlistedIds = useMemo(
    () =>
      isUnnarrowed && isChatsExpanded && listsNewestFirst
        ? unlistedRunningIds(datedConversations, listedIds)
        : [],
    [isUnnarrowed, isChatsExpanded, listsNewestFirst, datedConversations, listedIds],
  );
  const [runningIdsToFetch, answeringIds] = useMemo(
    () => splitRunningIds(unlistedIds, activeJobsData),
    [unlistedIds, activeJobsData],
  );
  const fetchedRunning = useRunningConversationsQuery(runningIdsToFetch);
  /** API runs can be many at once, so nothing is asked for one: `useReplyWatcher` has refreshed
   *  the lists when it began. */
  const answeringRows = useListedConversations(answeringIds);
  const unlistedRunning = useMemo(
    () => [...fetchedRunning, ...answeringRows],
    [fetchedRunning, answeringRows],
  );
  /** The archive keeps its server order, while search still promotes active matches. */
  const groupedConversations = useMemo(
    () =>
      groupConversationsByStatus(
        datedConversations,
        listedIds,
        {
          field: sort.field,
          direction: sort.direction,
          includePinned: isArchivedView,
        },
        isUnnarrowed ? unlistedRunning : undefined,
        waitingIds,
      ),
    [
      datedConversations,
      listedIds,
      isArchivedView,
      isUnnarrowed,
      unlistedRunning,
      waitingIds,
      sort.direction,
      sort.field,
    ],
  );

  /* Outside search, pins are stripped from the date groups. An all-pin page leaves
     the virtual list with no rows, so onRowsRendered never fires and later
     unpinned chats stay unreachable. Ask for another page only when the
     conversations input actually changes; a failed fetchNextPage leaves
     the same array and must not loop. */
  const paginatedFromRef = useRef<Array<TConversation | null> | null>(null);

  /* A drain that exhausted its retries leaves that array unchanged, so the
     guard above would bar every later attempt and the remaining chats would
     stay unreachable for the rest of the session. Collapsing the section is a
     deliberate act, so reopening it is allowed to try once more, which is a
     retry path rather than a loop. */
  useEffect(() => {
    if (!isChatsExpanded) {
      paginatedFromRef.current = null;
    }
  }, [isChatsExpanded]);

  useEffect(() => {
    if (!isChatsExpanded || isLoading || isSearchLoading || groupedConversations.length > 0) {
      return;
    }
    if (paginatedFromRef.current === rawConversations) {
      return;
    }
    paginatedFromRef.current = rawConversations;
    loadMoreConversations();
  }, [
    isChatsExpanded,
    isLoading,
    isSearchLoading,
    groupedConversations.length,
    rawConversations,
    loadMoreConversations,
  ]);

  const flattenedItems = useMemo(() => {
    const items: FlattenedItem[] = [];
    if (isChatsExpanded) {
      groupedConversations.forEach(([groupName, convos]) => {
        items.push({
          type: 'header',
          groupName,
          count: isStatusGroup(groupName) ? convos.length : undefined,
        });
        items.push(...convos.map((convo) => ({ type: 'convo' as const, convo })));
      });

      if (isLoading) {
        items.push({ type: 'loading' } as any);
      }
    }
    return items;
  }, [groupedConversations, isLoading, isChatsExpanded]);

  // Store flattenedItems in a ref for keyMapper to access without recreating cache
  const flattenedItemsRef = useRef(flattenedItems);
  flattenedItemsRef.current = flattenedItems;

  // Create a stable cache that doesn't depend on flattenedItems
  const cache = useMemo(
    () =>
      new CellMeasurerCache({
        fixedWidth: true,
        defaultHeight: Math.round(convoHeight * remScale),
        keyMapper: (index) => {
          const item = flattenedItemsRef.current[index];
          if (!item) {
            return `unknown-${index}`;
          }
          if (item.type === 'header') {
            return `header-${item.groupName}-${index === 0 ? 'first' : 'sub'}`;
          }
          if (item.type === 'convo') {
            return `convo-${item.convo.conversationId}`;
          }
          if (item.type === 'loading') {
            return 'loading';
          }
          return `unknown-${index}`;
        },
      }),
    [convoHeight, remScale],
  );

  /** Rows are sized in rem, so a UI scale change resizes them without changing the
   *  sidebar's physical width: pinned at its cap, the width effect below never fires
   *  and every cached height stays stale. */
  useEffect(() => {
    const frameId = requestAnimationFrame(() => {
      cache.clearAll();
      if (containerRef.current && 'recomputeRowHeights' in containerRef.current) {
        containerRef.current.recomputeRowHeights(0);
      }
    });
    return () => cancelAnimationFrame(frameId);
  }, [search.query, remScale, cache, containerRef]);

  /** Grid only re-derives row offsets when the row count changes; reorders that
   *  keep the count (e.g. a convo bumped across date groups) need an explicit recompute. */
  useEffect(() => {
    const frameId = requestAnimationFrame(() => {
      if (containerRef.current && 'recomputeRowHeights' in containerRef.current) {
        containerRef.current.recomputeRowHeights(0);
      }
    });
    return () => cancelAnimationFrame(frameId);
  }, [flattenedItems, containerRef]);

  /** CellMeasurerCache(fixedWidth) keys heights by row, not width. Rows first measured
   *  at a narrow width (e.g. mid expand-animation from a collapsed sidebar) would
   *  otherwise persist their wrapped heights — re-measure when the width changes. */
  const measuredWidthRef = useRef(0);
  useEffect(() => {
    if (listWidth === 0 || listWidth === measuredWidthRef.current) {
      return;
    }
    measuredWidthRef.current = listWidth;
    const frameId = requestAnimationFrame(() => {
      cache.clearAll();
      if (containerRef.current && 'recomputeRowHeights' in containerRef.current) {
        containerRef.current.recomputeRowHeights(0);
      }
    });
    return () => cancelAnimationFrame(frameId);
  }, [listWidth, cache, containerRef]);

  const rowRenderer = useCallback(
    ({ index, key, parent, style }) => {
      const item = flattenedItems[index];
      const rowProps = { cache, rowKey: key, parent, index, style };

      if (item.type === 'loading') {
        const loadingKey = 'loading';
        return (
          <MeasuredRow key={loadingKey} {...rowProps} rowKey={loadingKey}>
            <ListLoading />
          </MeasuredRow>
        );
      }

      if (item.type === 'header') {
        const headerKey = `header-${item.groupName}-${index === 0 ? 'first' : 'sub'}`;
        return (
          <MeasuredRow key={headerKey} {...rowProps} rowKey={headerKey}>
            <DateLabel
              groupName={item.groupName}
              isFirst={index === 0}
              isAlphabetical={isAlphabeticalSort(sort.field)}
              count={item.count}
            />
          </MeasuredRow>
        );
      }

      if (item.type === 'convo') {
        const convoId = item.convo.conversationId ?? '';
        const isGenerating = activeJobIds.has(convoId);
        /** Keyed by chat, not by the row index react-virtualized passes: an index key
         *  keeps a row's local state (an open delete dialog, a rename field) in its slot
         *  while a different chat moves into it. */
        const convoKey = item.convo.conversationId ? `convo-${item.convo.conversationId}` : key;
        return (
          <MeasuredRow key={convoKey} {...rowProps} rowKey={convoKey}>
            <Convo
              conversation={item.convo}
              retainView={moveToTop}
              toggleNav={toggleNav}
              isGenerating={isGenerating}
              isWorking={besideIds.has(convoId)}
              isWaiting={waitingIds.has(convoId)}
              showProjectBadge
              draggable
            />
          </MeasuredRow>
        );
      }

      return null;
    },
    [cache, flattenedItems, moveToTop, toggleNav, activeJobIds, besideIds, waitingIds, sort.field],
  );

  const getRowHeight = useCallback(
    ({ index }: { index: number }) => {
      if (cache.has(index, 0)) {
        return cache.getHeight(index, 0);
      }
      return estimateConversationRowHeight(
        flattenedItemsRef.current[index],
        index,
        convoHeight,
        remScale,
      );
    },
    [cache, convoHeight, remScale],
  );

  const throttledLoadMore = useMemo(
    () => throttle(loadMoreConversations, 300),
    [loadMoreConversations],
  );

  const handleRowsRendered = useCallback(
    ({ stopIndex }: { stopIndex: number }) => {
      /** Reaching the end of what is rendered only means the reader is near the
       *  end of the list when the reader can see it. A list still below the
       *  fold renders its first row to keep a height, and on a page whose chats
       *  are nearly all pinned that row is already within the threshold — which
       *  would spend another request on chats nobody has looked at. The list
       *  fills the moment it comes into view instead; a page holding no chats
       *  at all is drained by the separate all-pin effect above.
       *
       *  Asked here rather than read from the last frame: a commit that swaps
       *  what the sidebar holds — leaving a search restores the sections and
       *  the unfiltered page together — reports its rows before any observer
       *  has seen the new layout. */
      if (!isListOnScreen()) {
        return;
      }
      if (stopIndex >= flattenedItems.length - 8) {
        throttledLoadMore();
      }
    },
    [flattenedItems.length, throttledLoadMore, isListOnScreen],
  );
  const isListError =
    isChatsExpanded &&
    filteredConversations.length === 0 &&
    (failure != null || (isError && !isLoading && !isSearchLoading));
  const hasStaleFailure = isChatsExpanded && failure != null && filteredConversations.length > 0;

  /** A list that came back empty is a dead end the user has to be able to leave: say why
   *  it is empty and offer the way back. A drained page can still contain only pinned rows,
   *  which render in PinnedSection and do not make the account empty. */
  const hasUnfilteredRows =
    !search.query &&
    filterTags.length === 0 &&
    facetFilterCount === 0 &&
    !isArchivedView &&
    filteredConversations.length > 0;
  const isEmpty =
    isChatsExpanded &&
    !isLoading &&
    !isSearchLoading &&
    !isListError &&
    !hasNextPage &&
    groupedConversations.length === 0 &&
    !hasUnfilteredRows;

  /** Which dead end this is decides both the line and the glyph above it: a search
   *  that found nothing, a filter that matched nothing, an empty archive, an account
   *  whose chats all live under projects, and an account with no chats yet are five
   *  different situations wearing one sentence. */
  let emptyLabel: TranslationKeys = 'com_ui_no_chats';
  let emptyIcon: LucideIcon = MessageSquareDashed;
  if (search.query) {
    emptyLabel = 'com_ui_no_search_results';
    emptyIcon = SearchX;
  } else if (filterTags.length > 0 || facetFilterCount > 0) {
    emptyLabel = 'com_ui_no_chats_match_filters';
    emptyIcon = MessageSquareOff;
  } else if (isArchivedView) {
    emptyLabel = 'com_ui_no_archived_chats';
    emptyIcon = Archive;
  } else if (accountHasProjects) {
    emptyLabel = 'com_ui_no_unassigned_chats';
    emptyIcon = MessageSquareDashed;
  }
  const isEmptyWordingPending =
    isEmpty && !search.query && narrowedCount === 0 && !isArchivedView && isProjectsPending;

  let body: ReactNode = (
    <div ref={setListNode} className="flex-1">
      <List
        ref={containerRef}
        autoHeight
        width={listWidth}
        height={windowHeight}
        scrollTop={windowScrollTop}
        deferredMeasurementCache={cache}
        rowCount={flattenedItems.length}
        rowHeight={getRowHeight}
        rowRenderer={rowRenderer}
        overscanRowCount={10}
        aria-readonly={false}
        className="outline-hidden"
        aria-label={localize('com_ui_chats')}
        onRowsRendered={handleRowsRendered}
        tabIndex={-1}
        containerRole="rowgroup"
      />
      {hasStaleFailure && failure != null && (
        <div className="px-3 pt-2">
          <ErrorCard
            inline
            message={localize('com_ui_chats_load_error')}
            manualRetryFailed={failure.manualRetryFailed}
            action={retryAction(failure, localize('com_ui_retry'))}
          />
        </div>
      )}
    </div>
  );
  if (isListError) {
    let listRetryAction: ErrorCardAction | undefined = onRetry
      ? { label: localize('com_ui_retry'), onClick: onRetry }
      : undefined;
    if (failure != null) {
      listRetryAction = retryAction(failure, localize('com_ui_retry'));
    }
    body = (
      <div className="flex flex-1 items-center justify-center" data-testid="convo-list-error">
        <div className="w-full px-3">
          <ErrorCard
            className="w-full"
            message={localize('com_ui_chats_load_error')}
            manualRetryFailed={failure?.manualRetryFailed}
            action={listRetryAction}
          />
        </div>
      </div>
    );
  } else if (isSearchLoading || isEmptyWordingPending) {
    body = (
      <div
        className="text-text-primary flex flex-1 items-center justify-center"
        role="status"
        aria-busy="true"
      >
        <Spinner className="m-0" />
        <Shimmer className="ms-2">{localize('com_ui_loading')}</Shimmer>
      </div>
    );
  } else if (isEmpty) {
    body = (
      <div className="flex flex-1 items-center justify-center" data-testid="convo-list-empty">
        <EmptyState icon={emptyIcon} title={localize(emptyLabel)} />
      </div>
    );
  }

  return (
    <div
      ref={chatsRegionRef}
      className="group/section text-text-primary relative flex flex-1 flex-col pt-3 pb-2 text-sm"
    >
      <div className="px-3">
        <ChatsHeader
          isExpanded={isChatsExpanded}
          onToggle={() => setIsChatsExpanded(!isChatsExpanded)}
          trailing={chatsHeaderTrailing}
          highlight={isDropOver && canDrop}
        />
      </div>
      {body}
    </div>
  );
};

export { DateLabel };
export default memo(Conversations);

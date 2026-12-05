import { memo, useCallback, useLayoutEffect, useMemo, useRef } from 'react';
import { MessagesSquare } from 'lucide-react';
import { EmptyState, Spinner } from '@librechat/client';
import type { TConversation } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import type { ChatSort } from '~/components/Conversations/chatFilters';
import type { GridMeasurements } from '~/components/ui/VirtualGrid';
import { isAlphabeticalSort } from '~/components/Conversations/chatFilters';
import { GridHeading, NoMatches, VirtualGrid } from '~/components/ui';
import { DateLabel } from '~/components/Conversations/Conversations';
import ErrorDisplay from '~/components/Agents/ErrorDisplay';
import Convo from '~/components/Conversations/Convo';
import { useActiveJobs } from '~/data-provider';
import { groupConversations } from '~/utils';
import { useLocalize } from '~/hooks';

/** A tile is a 40px mark beside three lines of text, plus its padding. */
const TILE_HEIGHT = 88;

interface ChatListProps {
  conversations: TConversation[];
  sort: ChatSort;
  isLoading: boolean;
  isFetchingNextPage: boolean;
  hasNextPage: boolean;
  isError: boolean;
  /** The mounted rows belong to a query that is still changing: a debounce in
   *  flight, or the previous filter's pages kept on screen until the next
   *  result arrives. Paging those rows would request the wrong cursor. */
  suspended: boolean;
  /** Identity of what is listed. Changing it returns the reader to the top.
   *  Leaving the page and coming back with the same identity reopens the place
   *  they left, because this page unmounts on navigation and the sidebar does not. */
  scrollKey: string;
  /** The search the list is narrowed by, for the empty state. */
  query?: string;
  /** Pinned chats to lead the list under their own heading, kept out of the date groups.
   *  Absent where pins should sort with the rest, as on the Pinned tab or a filtered list. */
  pinnedConversations?: TConversation[];
  onClearSearch?: () => void;
  onLoadMore: () => void;
  onRetry: () => void;
}

/** The workspace page unmounts when a chat opens, so the scroll offset has to
 *  outlive the list. One slot is enough: a new listing starts at the top, and
 *  only the listing that was open when the reader left is restored. */
/** The heading pinned chats sit under; also the key DateLabel reads its name from. */
const PINNED_CHATS_GROUP = 'com_ui_pinned';

const retainedScroll: { key: string; top: number; rows: GridMeasurements } = {
  key: '',
  top: 0,
  rows: [],
};
const FRESH = { top: 0, rows: [] as GridMeasurements };

/** Where the reader left the listing `key` and how tall its rows measured, or a fresh list's top.
 *  The sizes matter as much as the offset: rows the reader scrolled past are not measured again,
 *  so an offset alone lands on the rows `TILE_HEIGHT` puts there, not the ones they saw. */
const savedPlace = (key: string) => (retainedScroll.key === key ? retainedScroll : FRESH);

function ChatList({
  conversations,
  sort,
  isLoading,
  isFetchingNextPage,
  hasNextPage,
  isError,
  suspended,
  scrollKey,
  query = '',
  pinnedConversations,
  onClearSearch,
  onLoadMore,
  onRetry,
}: ChatListProps) {
  const localize = useLocalize();
  const { data: activeJobsData } = useActiveJobs();
  const activeJobIds = useMemo(
    () => new Set(activeJobsData?.activeJobIds ?? []),
    [activeJobsData?.activeJobIds],
  );
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const scrollKeyRef = useRef(scrollKey);
  scrollKeyRef.current = scrollKey;
  /** The scroller reports 0 while it mounts, before the saved place is applied.
   *  Recording that 0 would replace the place saved for this same listing. */
  const restoredKeyRef = useRef<string | null>(null);
  const hasRows = conversations.length > 0 || (pinnedConversations?.length ?? 0) > 0;

  useLayoutEffect(() => {
    const node = scrollerRef.current;
    if (node == null || !hasRows || restoredKeyRef.current === scrollKey) {
      return;
    }
    restoredKeyRef.current = scrollKey;
    const { top, rows } = savedPlace(scrollKey);
    retainedScroll.key = scrollKey;
    retainedScroll.top = top;
    retainedScroll.rows = rows;
    node.scrollTop = top;
  }, [hasRows, scrollKey]);

  const retainRows = useCallback((rows: GridMeasurements) => {
    if (restoredKeyRef.current === scrollKeyRef.current) {
      retainedScroll.key = scrollKeyRef.current;
      retainedScroll.rows = rows;
    }
  }, []);

  const retainView = useCallback(() => {
    const node = scrollerRef.current;
    if (node != null && restoredKeyRef.current === scrollKeyRef.current) {
      retainedScroll.key = scrollKeyRef.current;
      retainedScroll.top = node.scrollTop;
    }
  }, []);

  const openConversation = useCallback(
    (after?: () => void) => {
      retainView();
      after?.();
    },
    [retainView],
  );

  const groups = useMemo(() => {
    if (pinnedConversations == null) {
      return groupConversations(conversations, {
        field: sort.field,
        direction: sort.direction,
        includePinned: true,
      });
    }
    /* Pins lead the list; the dated groups below leave them out so none shows twice. */
    const pinnedIds = new Set(pinnedConversations.map((convo) => convo.conversationId));
    const rest = conversations.filter((convo) => !pinnedIds.has(convo.conversationId));
    const dated = groupConversations(rest, {
      field: sort.field,
      direction: sort.direction,
      includePinned: false,
    });
    return pinnedConversations.length > 0
      ? [[PINNED_CHATS_GROUP, pinnedConversations] as (typeof dated)[number], ...dated]
      : dated;
  }, [conversations, pinnedConversations, sort.direction, sort.field]);

  const onLoadMoreRef = useRef(onLoadMore);
  onLoadMoreRef.current = onLoadMore;
  const loadMore = useCallback(() => onLoadMoreRef.current(), []);

  const place = savedPlace(scrollKey);
  const pageable = hasNextPage && !suspended && !isLoading;
  const waitingForRows = !hasRows && (isLoading || suspended || (hasNextPage && !isError));

  const errorCard = (
    <div className="w-full pt-2 pb-5" role="alert">
      <ErrorDisplay
        error={localize('com_ui_chats_load_error')}
        onRetry={onRetry}
        isRetrying={isLoading || isFetchingNextPage}
        context={{ searchQuery: query }}
      />
    </div>
  );

  let body: ReactNode;
  if (waitingForRows) {
    /* An empty page never renders a tile, so the near-end signal cannot fire from
       rows. The empty grid asks for the next page itself, and only once the
       caller's retry has cleared a failure. */
    body = (
      <>
        <div role="status" className="flex justify-center py-10">
          <Spinner aria-label={localize('com_ui_loading')} />
        </div>
        {pageable && !isError && (
          <VirtualGrid
            label={localize('com_ui_chats')}
            tiles={true}
            hasMore={true}
            onLoadMore={loadMore}
          >
            {[]}
          </VirtualGrid>
        )}
      </>
    );
  } else if (isError && !hasRows) {
    body = errorCard;
  } else if (!hasRows && query !== '') {
    body = (
      <NoMatches
        icon={MessagesSquare}
        message={localize('com_ui_no_chats_match')}
        onClear={onClearSearch}
      />
    );
  } else if (!hasRows) {
    body = <EmptyState icon={MessagesSquare} description={localize('com_ui_workspace_no_chats')} />;
  } else {
    body = (
      <>
        <VirtualGrid
          label={localize('com_ui_chats')}
          tiles={true}
          gap={2}
          estimateSize={TILE_HEIGHT}
          hasMore={hasNextPage && !suspended}
          loading={isFetchingNextPage}
          disabled={isError}
          onLoadMore={loadMore}
          initialOffset={place.top}
          initialMeasurements={place.rows}
          onMeasure={retainRows}
        >
          {groups.flatMap(([groupName, convos], groupIndex) => [
            <GridHeading key={`heading-${groupName}`}>
              <div className={groupIndex === 0 ? 'pb-1' : 'pt-4 pb-1'}>
                <DateLabel
                  groupName={groupName}
                  isFirst={true}
                  isAlphabetical={isAlphabeticalSort(sort.field)}
                  count={groupName === PINNED_CHATS_GROUP ? convos.length : undefined}
                />
              </div>
            </GridHeading>,
            ...convos.map((convo, index) => (
              <Convo
                key={convo.conversationId ?? `${groupName}-${index}`}
                conversation={convo}
                retainView={retainView}
                toggleNav={openConversation}
                isGenerating={activeJobIds.has(convo.conversationId ?? '')}
                showProjectBadge
              />
            )),
          ])}
        </VirtualGrid>
        {isError && errorCard}
      </>
    );
  }

  return (
    <div
      ref={scrollerRef}
      className="min-h-0 flex-1 overflow-y-auto"
      aria-busy={isLoading || isFetchingNextPage}
      onScroll={(event) => {
        if (restoredKeyRef.current === scrollKeyRef.current) {
          retainedScroll.key = scrollKeyRef.current;
          retainedScroll.top = event.currentTarget.scrollTop;
        }
      }}
    >
      {body}
    </div>
  );
}

export default memo(ChatList);

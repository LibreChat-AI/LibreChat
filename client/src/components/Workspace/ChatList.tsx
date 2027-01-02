import { memo, useCallback, useLayoutEffect, useMemo, useRef } from 'react';
import { atom, useStore } from 'jotai';
import { useTranslation } from 'react-i18next';
import { EmptyState, SectionIcons } from '@librechat/client';
import type { TConversation } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import type { ChatTab, ChatSort } from '~/components/Conversations/chatFilters';
import type { GridMeasurements } from '~/components/ui/VirtualGrid';
import type { TranslationKeys } from '~/hooks';
import { runningChats, waitingChats, besideChats } from '~/components/Conversations/running';
import { resolveProjectTimestamp } from '~/components/Projects/format';
import EdgeFades, { fadeInset } from '~/components/ui/EdgeFades';
import { formatChatDate } from '~/components/Conversations/date';
import { useRelativeClock } from '~/components/Projects/clock';
import { useKeptFailure } from '~/hooks/useLoadFailure';
import { useRefresh } from '~/components/ui/Refresh';
import Convo from '~/components/Conversations/Convo';
import LoadError from '~/components/ui/LoadError';
import { useActiveJobs } from '~/data-provider';
import { VirtualGrid } from '~/components/ui';
import { RowSkeletons } from './Skeletons';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

/** A row is one 44px line plus the list's 1px gap. */
const ROW_HEIGHT = 45;

/** What an empty list says on each of the page's tabs. */
const EMPTY: Record<ChatTab, TranslationKeys> = {
  all: 'com_ui_no_chats',
  pinned: 'com_ui_no_pinned_chats',
  shared: 'com_ui_no_shared_chats',
  archived: 'com_ui_no_archived_chats',
};

interface ChatListProps {
  conversations: TConversation[];
  sort: ChatSort;
  /** The page's tab, for what an empty list says. */
  tab?: ChatTab;
  isLoading: boolean;
  /** Any request for the list is in flight, a Retry's included. */
  isFetching: boolean;
  isFetchingNextPage: boolean;
  hasNextPage: boolean;
  isError: boolean;
  /** Why it failed, so a refusal is not asked again by itself. */
  error?: unknown;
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
  onLoadMore: () => void;
  onRetry: () => void;
}

interface Place {
  /** The listing the place belongs to. */
  key: string;
  /** How far the reader had scrolled. */
  top: number;
  /** How tall each row had measured. Rows the reader scrolled past are not measured again, so an
   *  offset alone lands on the rows `ROW_HEIGHT` puts there, not the ones they saw. */
  rows: GridMeasurements;
}

/** The workspace page unmounts when a chat opens, so the place the reader left has to outlive the
 *  list. One slot is enough: a new listing starts at the top, and only the listing that was open
 *  when the reader left is restored. Read through the store and never subscribed to, since it
 *  changes with every scroll. */
const placeAtom = atom<Place>({ key: '', top: 0, rows: [] });
const FRESH = { top: 0, rows: [] as GridMeasurements };

function ChatList({
  conversations: loaded,
  sort,
  tab = 'all',
  isLoading,
  isFetching,
  isFetchingNextPage,
  hasNextPage,
  isError,
  error,
  suspended,
  scrollKey,
  query = '',
  onLoadMore,
  onRetry,
}: ChatListProps) {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const locale = i18n?.language || undefined;
  const { data: activeJobsData } = useActiveJobs();
  const activeJobIds = useMemo(() => runningChats(activeJobsData), [activeJobsData]);
  const besideIds = useMemo(() => besideChats(activeJobsData), [activeJobsData]);
  const waitingIds = useMemo(() => waitingChats(activeJobsData), [activeJobsData]);
  const store = useStore();
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const scrollKeyRef = useRef(scrollKey);
  scrollKeyRef.current = scrollKey;
  /** The scroller reports 0 while it mounts, before the saved place is applied.
   *  Recording that 0 would replace the place saved for this same listing. */
  const restoredKeyRef = useRef<string | null>(null);
  /** Pages are cut against live sort values, so a chat that moves past the cursor while
   *  the list is open comes back on a later page; list it once, where it first arrived. */
  const conversations = useMemo(() => {
    const seen = new Set<string>();
    return loaded.filter((convo) => {
      const id = convo.conversationId;
      if (id == null) {
        return true;
      }
      if (seen.has(id)) {
        return false;
      }
      seen.add(id);
      return true;
    });
  }, [loaded]);
  const hasRows = conversations.length > 0;

  /** Where the reader left the listing `key`, or a fresh list's top. */
  const savedPlace = useCallback(
    (key: string) => {
      const place = store.get(placeAtom);
      return place.key === key ? place : FRESH;
    },
    [store],
  );

  useLayoutEffect(() => {
    const node = scrollerRef.current;
    if (node == null || !hasRows || restoredKeyRef.current === scrollKey) {
      return;
    }
    restoredKeyRef.current = scrollKey;
    const { top, rows } = savedPlace(scrollKey);
    store.set(placeAtom, { key: scrollKey, top, rows });
    node.scrollTop = top;
  }, [hasRows, scrollKey, savedPlace, store]);

  const retainRows = useCallback(
    (rows: GridMeasurements) => {
      if (restoredKeyRef.current === scrollKeyRef.current) {
        store.set(placeAtom, (place) => ({ ...place, key: scrollKeyRef.current, rows }));
      }
    },
    [store],
  );

  const retainView = useCallback(() => {
    const node = scrollerRef.current;
    if (node != null && restoredKeyRef.current === scrollKeyRef.current) {
      store.set(placeAtom, (place) => ({
        ...place,
        key: scrollKeyRef.current,
        top: node.scrollTop,
      }));
    }
  }, [store]);

  const openConversation = useCallback(
    (after?: () => void) => {
      retainView();
      after?.();
    },
    [retainView],
  );

  /** Each row shows the instant the list is ordered by; a title order shows the last activity.
   *  A chat archived before `archivedAt` was recorded is ordered by `createdAt` on the server. */
  const timestamps = useMemo(
    () =>
      conversations.map((convo) => {
        if (sort.field === 'archivedAt') {
          return resolveProjectTimestamp(convo.archivedAt, convo.createdAt);
        }
        if (sort.field === 'createdAt') {
          return resolveProjectTimestamp(convo.createdAt, convo.updatedAt);
        }
        return resolveProjectTimestamp(convo.updatedAt, convo.createdAt);
      }),
    [conversations, sort.field],
  );
  const now = useRelativeClock(timestamps);

  const onLoadMoreRef = useRef(onLoadMore);
  onLoadMoreRef.current = onLoadMore;
  const loadMore = useCallback(() => onLoadMoreRef.current(), []);

  const place = savedPlace(scrollKey);
  const pageable = hasNextPage && !suspended && !isLoading;
  const retry = useRefresh({ isError, isFetching, refetch: onRetry }, scrollKey);
  const failure = useKeptFailure(error, retry);
  const waitingForRows =
    !hasRows && !failure && (isLoading || suspended || (hasNextPage && !isError));

  let body: ReactNode;
  if (waitingForRows) {
    /* An empty page never renders a tile, so the near-end signal cannot fire from
       rows. The empty grid asks for the next page itself, and only once the
       caller's retry has cleared a failure. */
    body = (
      <>
        <span className="sr-only" role="status">
          {localize('com_ui_loading')}
        </span>
        <RowSkeletons icon={true} />
        {pageable && !isError && (
          <VirtualGrid label={localize('com_ui_chats')} hasMore={true} onLoadMore={loadMore}>
            {[]}
          </VirtualGrid>
        )}
      </>
    );
  } else if (failure && !hasRows) {
    body = (
      <div className="flex h-full flex-col px-3">
        <LoadError title={localize('com_ui_chats_load_error')} failure={failure} />
      </div>
    );
  } else if (!hasRows && query !== '') {
    body = (
      <EmptyState
        icon={SectionIcons.chats}
        title={localize('com_ui_no_results_found')}
        description={localize('com_ui_no_chats_match')}
      />
    );
  } else if (!hasRows) {
    body = <EmptyState icon={SectionIcons.chats} title={localize(EMPTY[tab])} />;
  } else {
    body = (
      <>
        <VirtualGrid
          label={localize('com_ui_chats')}
          gap={1}
          estimateSize={ROW_HEIGHT}
          hasMore={hasNextPage && !suspended}
          loading={isFetchingNextPage}
          disabled={isError}
          onLoadMore={loadMore}
          initialOffset={place.top}
          initialMeasurements={place.rows}
          onMeasure={retainRows}
        >
          {conversations.map((convo, index) => (
            <Convo
              key={convo.conversationId ?? `chat-${index}`}
              conversation={convo}
              retainView={retainView}
              toggleNav={openConversation}
              isGenerating={activeJobIds.has(convo.conversationId ?? '')}
              isWorking={besideIds.has(convo.conversationId ?? '')}
              isWaiting={waitingIds.has(convo.conversationId ?? '')}
              date={
                formatChatDate(timestamps[index], {
                  locale,
                  now,
                  justNowLabel: localize('com_ui_just_now'),
                  yesterdayLabel: localize('com_ui_date_yesterday'),
                }) ?? undefined
              }
            />
          ))}
        </VirtualGrid>
        {failure && (
          <div className="px-3 pt-2 pb-5">
            <LoadError beside title={localize('com_ui_chats_load_error')} failure={failure} />
          </div>
        )}
      </>
    );
  }

  return (
    /* Rows reach past the column by their own inset, so their titles line up with the page's
       name and their hover reaches beyond it. */
    <div className="relative -mx-3 flex min-h-0 flex-1 flex-col">
      <div
        ref={scrollerRef}
        className={cn(
          'min-h-0 flex-1 scrollbar-gutter-stable overflow-x-hidden overflow-y-auto',
          fadeInset,
        )}
        aria-busy={isLoading || isFetchingNextPage}
        onScroll={(event) => {
          if (restoredKeyRef.current === scrollKeyRef.current) {
            const top = event.currentTarget.scrollTop;
            store.set(placeAtom, (place) => ({ ...place, key: scrollKeyRef.current, top }));
          }
        }}
      >
        {body}
      </div>
      <EdgeFades surface="page" />
    </div>
  );
}

export default memo(ChatList);

import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import throttle from 'lodash/throttle';
import { useTranslation } from 'react-i18next';
import { AutoSizer, CellMeasurer, CellMeasurerCache, List } from 'react-virtualized';
import {
  Button,
  Spinner,
  Skeleton,
  EmptyState,
  useRemScale,
  SectionIcons,
} from '@librechat/client';
import type { TConversation } from 'librechat-data-provider';
import type { CSSProperties, FC, ReactNode } from 'react';
import type { MeasuredCellParent } from '~/components/Conversations/Conversations';
import { runningChats, waitingChats, besideChats } from '~/components/Conversations/running';
import { areConversationListItemFieldsEqual } from '~/components/Conversations/utils';
import { formatProjectRelativeDate, resolveProjectTimestamp } from './format';
import { OverflowTooltip, useRefresh } from '~/components/ui';
import { useLocalize, useNavigateToConvo } from '~/hooks';
import { useKeptFailure } from '~/hooks/useLoadFailure';
import { isConversationUnseen } from '~/utils/convos';
import ProjectChatOptions from './ProjectChatOptions';
import LoadError from '~/components/ui/LoadError';
import { useActiveJobs } from '~/data-provider';
import { useRelativeClock } from './clock';
import { cn } from '~/utils';

type ChatSortField = 'updatedAt' | 'createdAt';

type FlattenedItem = { type: 'convo'; convo: TConversation } | { type: 'loading' };

interface ProjectChatListProps {
  openChat?: (start: () => void) => void;
  conversations: TConversation[];
  isLoading: boolean;
  isFetchingNextPage: boolean;
  hasNextPage: boolean;
  isError?: boolean;
  /** Why it failed, so a refusal is not asked again by itself. */
  error?: unknown;
  isRetrying?: boolean;
  sortBy: ChatSortField;
  emptyLabel: string;
  loadMore: () => void;
  onRetry?: () => void;
}

interface MeasuredRowProps {
  cache: CellMeasurerCache;
  rowKey: string;
  parent: MeasuredCellParent;
  index: number;
  style: CSSProperties;
  children: ReactNode;
}

const MeasuredRow: FC<MeasuredRowProps> = memo(
  ({ cache, rowKey, parent, index, style, children }) => (
    <CellMeasurer cache={cache} columnIndex={0} key={rowKey} parent={parent} rowIndex={index}>
      {({ registerChild }) => (
        <div ref={registerChild as React.LegacyRef<HTMLDivElement>} style={style} role="row">
          <div role="gridcell">{children}</div>
        </div>
      )}
    </CellMeasurer>
  ),
);

MeasuredRow.displayName = 'ProjectWorkspaceMeasuredRow';

const LoadingRow = memo(() => {
  const localize = useLocalize();
  return (
    <div className="text-text-secondary flex items-center justify-center gap-2 py-4 text-sm">
      <Spinner className="shrink-0" />
      <span>{localize('com_ui_loading')}</span>
    </div>
  );
});

LoadingRow.displayName = 'ProjectWorkspaceLoadingRow';

/** The height of one chat row, in rem. */
const ROW_REM = 2.25;

const CHAT_SKELETON_ROWS = ['w-44', 'w-56', 'w-40', 'w-52', 'w-36', 'w-48'];

const ChatListSkeleton = () => (
  <div className="flex flex-col" role="status" aria-busy="true">
    {CHAT_SKELETON_ROWS.map((widthClass, index) => (
      <div key={index} className="flex items-center gap-2.5 px-2 py-2.5" aria-hidden="true">
        <Skeleton className="size-4 shrink-0 rounded" />
        <span className={cn('block max-w-[65%]', widthClass)}>
          <Skeleton className="h-3.5 w-full rounded" />
        </span>
        <Skeleton className="ms-auto h-3 w-12 shrink-0 rounded" />
      </div>
    ))}
  </div>
);

const ConversationRow = memo(
  ({
    conversation,
    openChat,
    isGenerating,
    isWorking,
    isWaiting,
    locale,
    sortBy,
    now,
  }: {
    conversation: TConversation;
    openChat?: ProjectChatListProps['openChat'];
    isGenerating: boolean;
    isWorking: boolean;
    isWaiting: boolean;
    locale?: string;
    sortBy: ChatSortField;
    now: Date;
  }) => {
    const { navigateToConvo } = useNavigateToConvo();
    const localize = useLocalize();
    const conversationId = conversation.conversationId ?? '';
    const title = conversation.title?.trim() || localize('com_ui_untitled');
    const resolved =
      sortBy === 'createdAt'
        ? resolveProjectTimestamp(conversation.createdAt, conversation.updatedAt)
        : resolveProjectTimestamp(conversation.updatedAt, conversation.createdAt);
    const activity = formatProjectRelativeDate(resolved, {
      locale,
      now,
      justNowLabel: localize('com_ui_just_now'),
      yesterdayLabel: localize('com_ui_date_yesterday'),
    });
    const [isMenuOpen, setIsMenuOpen] = useState(false);
    let statusIndicator: ReactNode = null;
    if (isWaiting) {
      statusIndicator = (
        <>
          <span aria-hidden="true" className="bg-status-warning size-2 shrink-0 rounded-full" />
          <span className="sr-only">{localize('com_ui_work_needs_you')}</span>
        </>
      );
    } else if (isGenerating || isWorking) {
      statusIndicator = (
        <Spinner
          className="size-3.5 shrink-0"
          aria-label={localize(isGenerating ? 'com_ui_generating' : 'com_ui_running_chats')}
        />
      );
    }

    return (
      <article
        className={cn(
          'group group/project-chat hover:bg-surface-hover flex items-center rounded-lg transition-colors',
          isMenuOpen && 'bg-surface-hover',
        )}
      >
        <Button
          type="button"
          variant="row-content"
          className="h-auto min-w-0 flex-1"
          onClick={() => {
            const start = () => navigateToConvo(conversation);
            if (openChat) openChat(start);
            else start();
          }}
        >
          <span className="flex w-full min-w-0 items-center gap-2.5 py-2">
            <SectionIcons.chats
              className="text-text-secondary size-4 shrink-0"
              aria-hidden="true"
            />
            <OverflowTooltip
              description={title}
              side="top"
              render={
                <span
                  data-overflow-target=""
                  dir="auto"
                  className={cn(
                    'text-text-primary min-w-0 flex-1 truncate text-start text-sm font-normal',
                    isWaiting && 'font-semibold',
                  )}
                >
                  {title}
                </span>
              }
            />
            {statusIndicator}
            {isWorking && !isGenerating && !isWaiting && isConversationUnseen(conversation) && (
              <span
                role="img"
                aria-label={localize('com_ui_unread')}
                className="bg-status-info size-2 shrink-0 rounded-full"
              />
            )}
            {activity ? (
              <time
                dateTime={activity.raw}
                className="text-text-tertiary shrink-0 text-xs whitespace-nowrap tabular-nums"
              >
                {activity.label}
              </time>
            ) : null}
          </span>
        </Button>
        {conversationId ? (
          <div className="me-2 flex shrink-0 items-center justify-center">
            <ProjectChatOptions
              conversation={conversation}
              isMenuOpen={isMenuOpen}
              setIsMenuOpen={setIsMenuOpen}
            />
          </div>
        ) : null}
      </article>
    );
  },
  (prevProps, nextProps) =>
    areConversationListItemFieldsEqual(prevProps.conversation, nextProps.conversation) &&
    prevProps.openChat === nextProps.openChat &&
    prevProps.isGenerating === nextProps.isGenerating &&
    prevProps.isWorking === nextProps.isWorking &&
    prevProps.isWaiting === nextProps.isWaiting &&
    prevProps.locale === nextProps.locale &&
    prevProps.sortBy === nextProps.sortBy &&
    prevProps.now.getTime() === nextProps.now.getTime(),
);

ConversationRow.displayName = 'ProjectWorkspaceConversationRow';

const ProjectChatList = ({
  openChat,
  conversations,
  isLoading,
  isFetchingNextPage,
  hasNextPage,
  isError = false,
  error,
  isRetrying = false,
  sortBy,
  emptyLabel,
  loadMore,
  onRetry,
}: ProjectChatListProps) => {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const locale = i18n?.language || undefined;
  const { data: activeJobsData } = useActiveJobs();
  const remScale = useRemScale();
  const activeJobIds = useMemo(() => runningChats(activeJobsData), [activeJobsData]);
  const besideIds = useMemo(() => besideChats(activeJobsData), [activeJobsData]);
  const waitingIds = useMemo(() => waitingChats(activeJobsData), [activeJobsData]);
  const retry = useRefresh(
    {
      isError,
      isFetching: isRetrying,
      refetch: () => onRetry?.(),
    },
    sortBy,
  );
  const failure = useKeptFailure(error, retry);
  const chatTimestamps = useMemo(
    () =>
      conversations.map((conversation) =>
        sortBy === 'createdAt'
          ? resolveProjectTimestamp(conversation.createdAt, conversation.updatedAt)
          : resolveProjectTimestamp(conversation.updatedAt, conversation.createdAt),
      ),
    [conversations, sortBy],
  );
  const now = useRelativeClock(chatTimestamps);

  const flattenedItems = useMemo(() => {
    const items: FlattenedItem[] = [];
    const seenIds = new Set<string>();
    for (const convo of conversations) {
      const id = convo.conversationId;
      if (id) {
        if (seenIds.has(id)) {
          continue;
        }
        seenIds.add(id);
      }
      items.push({ type: 'convo', convo });
    }
    if (isFetchingNextPage) {
      items.push({ type: 'loading' });
    }
    return items;
  }, [conversations, isFetchingNextPage]);

  const flattenedItemsRef = useRef(flattenedItems);
  flattenedItemsRef.current = flattenedItems;

  const cache = useMemo(
    () =>
      new CellMeasurerCache({
        fixedWidth: true,
        defaultHeight: Math.round(40 * remScale),
        keyMapper: (index) => {
          const item = flattenedItemsRef.current[index];
          if (!item) {
            return `project-workspace-unknown-${index}`;
          }
          if (item.type === 'convo') {
            return `project-workspace-convo-${item.convo.conversationId}`;
          }
          return `project-workspace-${item.type}`;
        },
      }),
    [remScale],
  );

  const listRef = useRef<List | null>(null);

  useEffect(() => {
    const frameId = requestAnimationFrame(() => {
      cache.clearAll();
      listRef.current?.recomputeRowHeights(0);
    });
    return () => cancelAnimationFrame(frameId);
  }, [cache, conversations.length, sortBy]);

  const throttledLoadMore = useMemo(() => throttle(loadMore, 300), [loadMore]);

  const rowRenderer = useCallback(
    ({ index, key, parent, style }) => {
      const item = flattenedItems[index];
      const rowProps = { cache, rowKey: key, parent, index, style };

      if (item.type === 'loading') {
        return (
          <MeasuredRow key={key} {...rowProps}>
            <LoadingRow />
          </MeasuredRow>
        );
      }

      /** Keyed by chat so a row's local state stays with its chat when rows move. */
      const convoId = item.convo.conversationId ?? '';
      const convoKey = item.convo.conversationId ? `convo-${item.convo.conversationId}` : key;
      return (
        <MeasuredRow key={convoKey} {...rowProps} rowKey={convoKey}>
          <ConversationRow
            conversation={item.convo}
            openChat={openChat}
            isGenerating={activeJobIds.has(convoId)}
            isWorking={besideIds.has(convoId)}
            isWaiting={waitingIds.has(convoId)}
            locale={locale}
            sortBy={sortBy}
            now={now}
          />
        </MeasuredRow>
      );
    },
    [activeJobIds, besideIds, waitingIds, cache, flattenedItems, locale, now, openChat, sortBy],
  );

  const getRowHeight = useCallback(
    ({ index }: { index: number }) => cache.getHeight(index, 0),
    [cache],
  );

  const handleRowsRendered = useCallback(
    ({ stopIndex }: { stopIndex: number }) => {
      if (
        hasNextPage &&
        !isError &&
        !isFetchingNextPage &&
        stopIndex >= flattenedItems.length - 6
      ) {
        throttledLoadMore();
      }
    },
    [flattenedItems.length, hasNextPage, isError, isFetchingNextPage, throttledLoadMore],
  );

  /* Ahead of loading: a retry puts a list without rows back to loading. */
  if (failure && !conversations.length) {
    return (
      <div className="flex min-h-[280px] flex-1 flex-col">
        <LoadError title={localize('com_ui_chats_load_error')} failure={failure} />
      </div>
    );
  }

  if (isLoading && !conversations.length) {
    return <ChatListSkeleton />;
  }

  /** Outside the virtualized list: as a measured row the message sits at the top of a
   *  full-height viewport, and the panel is the thing that should center it. */
  if (!conversations.length) {
    return (
      <div className="flex min-h-[280px] flex-1 flex-col">
        <EmptyState icon={SectionIcons.chats} title={emptyLabel} />
      </div>
    );
  }

  return (
    <div
      className="flex flex-1 flex-col overflow-hidden"
      style={{ minHeight: `min(21.5rem, ${flattenedItems.length * ROW_REM + 0.5}rem)` }}
    >
      <div className="min-h-0 flex-1 overflow-hidden">
        <AutoSizer>
          {({ width, height }) => (
            <List
              aria-label={localize('com_ui_chats')}
              containerRole="rowgroup"
              ref={listRef}
              width={width}
              height={height}
              rowCount={flattenedItems.length}
              rowHeight={getRowHeight}
              rowRenderer={rowRenderer}
              deferredMeasurementCache={cache}
              overscanRowCount={8}
              onRowsRendered={handleRowsRendered}
              className="outline-none"
              tabIndex={-1}
            />
          )}
        </AutoSizer>
      </div>
      {failure ? (
        <div className="mt-2 shrink-0">
          <LoadError beside title={localize('com_ui_chats_load_error')} failure={failure} />
        </div>
      ) : null}
    </div>
  );
};

export default memo(ProjectChatList);

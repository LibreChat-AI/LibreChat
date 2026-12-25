import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Shapes } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { EmptyState, ResultsStatus, Skeleton } from '@librechat/client';
import type { TArtifact, TArtifactEntry } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks/useLocalize';
import type { Dialog } from './Menu';
import { formatProjectRelativeDate, resolveProjectTimestamp } from '~/components/Projects/format';
import { ErrorCard, PanelContent, Refresh, VirtualGrid, useRefresh } from '~/components/ui';
import { useRelativeClock } from '~/components/Projects/clock';
import { useArtifactsQuery } from '~/data-provider/Exhibits';
import useLocalize from '~/hooks/useLocalize';
import Dialogs from './Dialogs';
import Row from './Row';

export type LibraryTab = 'mine' | 'shared' | 'archived';

const EMPTY: Record<LibraryTab, TranslationKeys> = {
  mine: 'com_ui_exhibits_empty',
  shared: 'com_ui_exhibits_empty_shared',
  archived: 'com_ui_exhibits_empty_archived',
};

const ROW_HEIGHT = 56;
const SKELETON_ROWS = 7;

/** Leaves the end of each row free for its menu, so the date stays where it first shows. */
const skeleton = (
  <div className="flex flex-col gap-px" aria-hidden="true">
    {Array.from({ length: SKELETON_ROWS }, (_, index) => (
      <div key={index} className="flex h-14 items-center gap-3 ps-3 pe-15">
        <Skeleton className="size-4 shrink-0 rounded" />
        <div className="flex flex-1 flex-col gap-1.5">
          <Skeleton className="h-3.5 w-48 max-w-[60%] rounded" />
          <Skeleton className="h-3 w-32 max-w-[40%] rounded" />
        </div>
        <Skeleton className="h-3 w-14 shrink-0 rounded" />
      </div>
    ))}
  </div>
);

/** The artifacts of one tab. Mounted anew for each, so that none shows the entries of another. */
export default function List({ tab, query }: { tab: LibraryTab; query: string }) {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const locale = i18n?.language || undefined;
  const host = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  /** Whoever may archive what others made must be able to find it again. */
  const list = useArtifactsQuery({
    archived: tab === 'archived',
    scope: tab === 'archived' ? 'all' : tab,
    ...(query && { query }),
  });
  const { data, fetchNextPage, hasNextPage, isFetching, isPreviousData, refetch } = list;

  /** An artifact that changes while the list is read moves to the front and comes twice. */
  const entries = useMemo(() => {
    const byId = new Map<string, TArtifactEntry>();
    for (const entry of data?.pages.flatMap((page) => page.data) ?? []) {
      if (!byId.has(entry.artifactId)) {
        byId.set(entry.artifactId, entry);
      }
    }
    return [...byId.values()];
  }, [data?.pages]);

  /** The search whose further page did not load: trying again repeats that page only. */
  const [failedFor, setFailedFor] = useState<string | null>(null);
  const isPageFailed = list.isError && failedFor === query;
  const loadMore = useCallback(async () => {
    /** Without `cancelRefetch`, scrolling on would begin the same page anew each time. */
    const result = await fetchNextPage({ cancelRefetch: false });
    setFailedFor(result.isError ? query : null);
  }, [fetchNextPage, query]);
  const retry = useRefresh(
    { isError: list.isError, isFetching, refetch: isPageFailed ? loadMore : refetch },
    query,
  );

  useEffect(() => {
    scroller.current?.scrollTo?.({ top: 0 });
  }, [query]);

  const [asking, setAsking] = useState<{ artifact: TArtifact; dialog: Dialog } | null>(null);
  const trigger = useRef<HTMLElement | null>(null);
  const ask = useCallback(
    (artifact: TArtifact, dialog: Dialog, button: HTMLButtonElement | null) => {
      trigger.current = button;
      setAsking({ artifact, dialog });
    },
    [],
  );

  /**
   * Where the focus was. A row is made anew when the order changes, and goes away when its artifact
   * is archived or deleted; a person on the keyboard would be back at the start of the page.
   */
  const held = useRef<{ id?: string; isMenu: boolean } | null>(null);
  useEffect(() => {
    if (asking) {
      return;
    }
    /** After the dialog has given the focus back, or has tried to. */
    const timer = setTimeout(() => {
      const isLost = document.activeElement === null || document.activeElement === document.body;
      if (!isLost || !held.current) {
        return;
      }
      const { id, isMenu } = held.current;
      const row = id && host.current?.querySelector(`[data-artifact="${CSS.escape(id)}"]`);
      const target = row ? row.querySelector<HTMLElement>(isMenu ? 'button' : 'a') : host.current;
      target?.focus({ preventScroll: true });
    });
    return () => clearTimeout(timer);
  }, [entries, asking, retry.failed]);

  const times = useMemo(
    () => entries.map(({ updatedAt }) => resolveProjectTimestamp(updatedAt)),
    [entries],
  );
  const now = useRelativeClock(times);
  const isEmpty = entries.length === 0;
  const isWaiting = !retry.failed && isEmpty && (list.isLoading || isPreviousData);

  const problem = retry.failed && (
    <ErrorCard
      message={localize('com_ui_exhibits_error')}
      action={{
        label: (
          <>
            <Refresh spinning={retry.busy} />
            {localize('com_ui_retry')}
          </>
        ),
        onClick: retry.run,
        disabled: retry.busy,
        'aria-busy': retry.busy,
      }}
    />
  );
  const nothing = query ? (
    <EmptyState
      icon={Shapes}
      title={localize('com_ui_no_results_found')}
      description={localize('com_ui_exhibits_no_match')}
    />
  ) : (
    <EmptyState
      icon={Shapes}
      title={localize(EMPTY[tab])}
      description={tab === 'mine' ? localize('com_ui_exhibits_empty_info') : undefined}
    />
  );

  return (
    <PanelContent ref={scroller} isLoading={isWaiting} skeleton={skeleton} className="-mx-3">
      <div
        ref={host}
        tabIndex={-1}
        aria-busy={isPreviousData}
        onPointerDown={({ target, currentTarget }) => {
          if (target instanceof Node && currentTarget.contains(target)) {
            held.current = null;
          }
        }}
        onFocus={({ target, currentTarget }) => {
          /** Menus and dialogs are somewhere else in the page, but their events arrive here too. */
          if (!currentTarget.contains(target)) {
            return;
          }
          const id = target.closest<HTMLElement>('[data-artifact]')?.dataset.artifact;
          held.current = { id, isMenu: target.tagName === 'BUTTON' };
        }}
        className="flex min-h-full min-w-0 flex-col focus-visible:outline-hidden"
      >
        <ResultsStatus
          query={query}
          count={isPreviousData || retry.failed ? undefined : entries.length}
          hasMore={hasNextPage === true}
        />
        {!isEmpty && (
          <VirtualGrid
            gap={1}
            estimateSize={ROW_HEIGHT + 1}
            label={localize('com_ui_exhibits')}
            hasMore={hasNextPage === true && !isPreviousData}
            loading={list.isFetchingNextPage}
            disabled={retry.failed || isFetching}
            onLoadMore={() => void loadMore()}
          >
            {entries.map((entry, index) => (
              <Row
                key={entry.artifactId}
                entry={entry}
                onAsk={ask}
                isAsking={asking?.artifact.artifactId === entry.artifactId}
                changed={formatProjectRelativeDate(times[index], {
                  now,
                  locale,
                  justNowLabel: localize('com_ui_just_now'),
                  yesterdayLabel: localize('com_ui_date_yesterday'),
                })}
              />
            ))}
          </VirtualGrid>
        )}
        {problem && (
          <div className={isEmpty ? 'mx-auto my-auto w-full max-w-md' : 'mt-4 px-3'}>{problem}</div>
        )}
        {isEmpty && !problem && nothing}
        {asking && <Dialogs {...asking} triggerRef={trigger} onClose={() => setAsking(null)} />}
      </div>
    </PanelContent>
  );
}

import { useRef, useState, useEffect, useCallback, useLayoutEffect } from 'react';
import { Search as SearchIcon } from 'lucide-react';
import { Button, EmptyState, ResultsStatus } from '@librechat/client';
import type { ComponentType, MutableRefObject, ReactNode } from 'react';
import type { GridMeasurements } from '~/components/ui/VirtualGrid';
import type { EntryGroup, Layout, Place } from './types';
import type { Filter, Search } from './Toolbar';
import VirtualGrid, { GridHeading } from '~/components/ui/VirtualGrid';
import EdgeFades, { fadeInset } from '~/components/ui/EdgeFades';
import { RowSkeletons } from '~/components/Workspace/Skeletons';
import { useLocalize } from '~/hooks';
import Toolbar from './Toolbar';
import { cn } from '~/utils';
import Head from './Head';
import Row from './Row';

const ROW = 53;

export interface ListProps {
  label: string;
  groups: EntryGroup[];
  layout: Layout;
  tab?: string;
  search: Search;
  filters: Filter[];
  onClear: () => void;
  filtered: boolean;
  lead?: ReactNode;
  loading: boolean;
  problem?: ReactNode;
  alert?: ReactNode;
  notice?: ReactNode;
  empty: { icon: ComponentType<{ className?: string }>; title: string; description?: string };
  hasMore?: boolean;
  loadingMore?: boolean;
  held?: boolean;
  onLoadMore?: () => void;
  place?: MutableRefObject<Place>;
}

export default function List({
  label,
  groups,
  layout,
  tab,
  search,
  filters,
  onClear,
  filtered,
  lead,
  loading,
  problem,
  alert,
  notice,
  empty,
  hasMore = false,
  loadingMore = false,
  held = false,
  onLoadMore,
  place,
}: ListProps) {
  const localize = useLocalize();
  const scroller = useRef<HTMLDivElement>(null);
  const start = useRef<HTMLDivElement>(null);
  const now = Math.floor(Date.now() / 60000) * 60000;
  const count = groups.reduce((sum, { entries }) => sum + entries.length, 0);
  const waiting =
    loading ||
    (count === 0 &&
      problem == null &&
      alert == null &&
      (loadingMore || (hasMore && !held && onLoadMore != null)));
  const shown = !loading && problem == null && count > 0;
  const none = !waiting && problem == null && !hasMore && !alert && count === 0;
  const bare = none && !filtered && tab === 'all';

  /* Another selection starts at its first row, without moving the filters just used. */
  const scope = JSON.stringify([tab, search.value, ...filters.map(({ value }) => value)]);
  const [previous, setPrevious] = useState(scope);
  useLayoutEffect(() => {
    if (previous === scope) {
      return;
    }
    setPrevious(scope);
    const top = start.current?.offsetTop ?? 0;
    if (scroller.current && scroller.current.scrollTop > top) {
      scroller.current.scrollTop = top;
    }
    if (place) {
      place.current.offset = Math.min(place.current.offset, top);
      place.current.sizes = undefined;
    }
  }, [previous, scope, place]);

  // An empty page can have a cursor before there is a row for the grid to observe.
  useEffect(() => {
    if (!count && hasMore && !loading && !loadingMore && !held && !problem) onLoadMore?.();
  }, [count, hasMore, loading, loadingMore, held, problem, onLoadMore]);

  const returned = useRef(false);
  useEffect(() => {
    const opened = place?.current.opened;
    if (!shown || returned.current) {
      return;
    }
    returned.current = true;
    if (opened == null) {
      return;
    }
    place!.current.opened = undefined;
    scroller.current
      ?.querySelector<HTMLElement>(
        `:is([data-entry="${CSS.escape(opened)}"], [data-card="${CSS.escape(opened)}"]) :is(a, button)`,
      )
      ?.focus({ preventScroll: true });
  }, [shown, place]);

  const keepSizes = useCallback(
    (sizes: GridMeasurements) => {
      if (place) {
        place.current.sizes = sizes;
      }
    },
    [place],
  );
  const keepOpened = useCallback(
    (id: string) => {
      if (place) {
        place.current.opened = id;
      }
    },
    [place],
  );

  return (
    /* Rows reach past the column by their own inset, so what is in them lines up with the page's
       name and the search, and their hover reaches beyond it. */
    <div className="relative -mx-2 flex min-h-0 flex-1 flex-col">
      <div
        ref={scroller}
        data-agents-scroller=""
        onScroll={(event) => {
          if (place && shown) {
            place.current.offset = event.currentTarget.scrollTop;
          }
        }}
        className={cn(
          '@container relative flex min-h-0 flex-1 scroll-pt-32 flex-col overflow-x-hidden overflow-y-auto max-md:scroll-pt-6',
          fadeInset,
          'pt-0',
          alert != null && 'scroll-pb-24',
        )}
      >
        {lead && <div className="px-2 pt-6 max-md:pt-4">{lead}</div>}
        <div ref={start} />
        <div className="bg-surface-primary-alt sticky top-0 z-20 shrink-0 pt-6 max-md:static max-md:pt-4 md:-mb-2 md:pb-2">
          {!bare && (
            <div className="px-2">
              <Toolbar search={search} filters={filters} onClear={onClear} />
            </div>
          )}
        </div>
        {(waiting || shown) && (
          <div className="pt-2 max-md:hidden">
            <Head layout={layout} />
          </div>
        )}
        <ResultsStatus
          query={filtered ? scope : ''}
          count={!alert && (shown || none) ? count : undefined}
          hasMore={hasMore}
        />
        {waiting && (
          <div aria-busy="true">
            <span className="sr-only" role="status">
              {localize('com_ui_loading')}
            </span>
            <RowSkeletons icon />
          </div>
        )}
        {problem}
        {shown && (
          <div className="pt-1">
            <VirtualGrid
              label={label}
              gap={1}
              estimateSize={ROW}
              hasMore={hasMore}
              loading={loadingMore}
              disabled={held}
              onLoadMore={onLoadMore}
              initialOffset={place?.current.offset}
              initialMeasurements={place?.current.sizes}
              onMeasure={place && keepSizes}
            >
              {groups.flatMap((group) => {
                const rows = group.entries.map((entry) => (
                  <Row key={entry.id} entry={entry} layout={layout} now={now} onOpen={keepOpened} />
                ));
                return group.label != null && rows.length > 0
                  ? [
                      <GridHeading key={`heading-${group.id}`}>
                        <h2 className="text-text-primary px-2 pt-6 pb-2 text-sm font-semibold">
                          {group.label}
                        </h2>
                      </GridHeading>,
                      ...rows,
                    ]
                  : rows;
              })}
            </VirtualGrid>
          </div>
        )}
        {none && (
          <div className="flex min-h-64 flex-1 flex-col items-center justify-center">
            {filtered ? (
              <>
                <div className="flex w-full">
                  <EmptyState icon={SearchIcon} title={localize('com_ui_no_results_found')} />
                </div>
                <Button type="button" variant="outline" size="sm" onClick={onClear}>
                  {localize('com_ui_clear_filters')}
                </Button>
              </>
            ) : (
              <EmptyState {...empty} />
            )}
          </div>
        )}
        {notice != null && <div className="px-2 pt-4">{notice}</div>}
        {alert != null && (
          /* Down to the edge: the scroller holds a sticky child above its own padding. */
          <div className="bg-surface-primary-alt sticky -bottom-8 z-10 -mb-8 shrink-0 px-2 pt-3 pb-8">
            {alert}
          </div>
        )}
      </div>
      <EdgeFades surface="page" />
    </div>
  );
}

import { Skeleton } from '@librechat/client';
import { cn } from '~/utils';

/** What a `TileGrid` shows while it loads: the grid's own columns, gaps and card shape. Each bar
 *  stands in a line box of the text it is there for, so a card keeps its height when it arrives. */
export function TileSkeletons({
  count = 9,
  lines = 2,
  meta = false,
}: {
  count?: number;
  /** Lines of description under the name; `phone` keeps the second one on a phone only. */
  lines?: 1 | 2 | 'phone';
  /** Also keeps the place of a tile's last line, such as a count. */
  meta?: boolean;
}) {
  return (
    <div
      className="grid auto-rows-fr grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3"
      aria-hidden="true"
    >
      {Array.from({ length: count }, (_, index) => (
        <div key={index} className="border-border-light flex gap-3 rounded-2xl border px-3.5 py-3">
          <Skeleton className="size-10 shrink-0 rounded-xl" />
          <div className="min-w-0 flex-1">
            <div className="flex h-lh items-center text-sm">
              <Skeleton className="h-3.5 w-2/5 rounded" />
            </div>
            <div className="mt-1 text-xs leading-relaxed">
              <div
                className={cn(
                  'flex h-lh items-center',
                  /* A single line keeps whole pixels, as the tile does. */
                  lines === 1 && 'h-5',
                  lines === 'phone' && 'sm:h-5',
                )}
              >
                <Skeleton className="h-3 w-4/5 rounded" />
              </div>
              {lines !== 1 && (
                <div className={cn('flex h-lh items-center', lines === 'phone' && 'sm:hidden')}>
                  <Skeleton className="h-3 w-1/2 rounded" />
                </div>
              )}
            </div>
            {meta && (
              <div className="mt-1 flex h-lh items-center text-xs">
                <Skeleton className="h-3 w-12 rounded" />
              </div>
            )}
          </div>
        </div>
      ))}
    </div>
  );
}

/** What a page's flat list shows while it loads: one line with a trailing date. */
export function RowSkeletons({ count = 9, icon = false }: { count?: number; icon?: boolean }) {
  return (
    <div className="flex flex-col gap-px" aria-hidden="true">
      {Array.from({ length: count }, (_, index) => (
        <div key={index} className="flex h-11 items-center gap-3 px-3">
          {icon && <Skeleton className="size-5 shrink-0 rounded-full" />}
          <Skeleton className="h-3.5 w-48 max-w-[60%] rounded" />
          <Skeleton className="ms-auto h-3 w-14 shrink-0 rounded" />
        </div>
      ))}
    </div>
  );
}

/** The padding of a compact table cell. */
const CELL = 'px-2 sm:px-4';

function Cell({ className, head = false }: { className: string; head?: boolean }) {
  return (
    <div className={cn('shrink-0', CELL, className)}>
      <Skeleton className={cn('h-3 rounded', head ? 'w-10' : 'w-14')} />
    </div>
  );
}

/** What a listing table shows while it loads: its header, then rows of a mark, a name over its
 *  summary and a date, each in the line box of its text. A phone has no room for the date and puts
 *  the kind, or the count of reports, under the summary. */
export function TableSkeletons({
  count = 6,
  listing = false,
}: {
  count?: number;
  /** Also keeps the places of a listing's kind, category, author and installs. */
  listing?: boolean;
}) {
  const cells = (head: boolean) => (
    <>
      {listing && (
        <>
          <Cell head={head} className="hidden w-32 sm:block" />
          <Cell head={head} className="hidden w-32 lg:block" />
          <Cell head={head} className="hidden w-36 lg:block" />
          <Cell head={head} className="hidden w-24 md:block" />
        </>
      )}
      <Cell head={head} className="hidden w-32 sm:block" />
    </>
  );
  return (
    <div className="flex flex-col" aria-hidden="true">
      <div className="h-theme-table-head-compact flex items-center">
        <div className={cn('min-w-0 flex-1', CELL)}>
          <Skeleton className="h-3 w-10 rounded" />
        </div>
        {cells(true)}
      </div>
      {Array.from({ length: count }, (_, index) => (
        <div
          key={index}
          className="py-theme-table-cell-dense sm:py-theme-table-cell-compact flex items-center"
        >
          <div className={cn('flex min-w-0 flex-1 items-center gap-3', CELL)}>
            <Skeleton className="size-9 shrink-0 rounded-lg" />
            <TitleLines last={listing ? 'h-6' : 'h-4'} />
          </div>
          {cells(false)}
        </div>
      ))}
    </div>
  );
}

/** A name over its summary, in the line boxes of a list row's first cell. `last` is the height of
 *  the line a phone adds below them. */
export function TitleLines({ last }: { last: string }) {
  return (
    <div className="min-w-0 flex-1">
      <div className="flex h-5 items-center">
        <Skeleton className="h-3.5 w-48 max-w-[60%] rounded" />
      </div>
      <div className="flex h-4 items-center">
        <Skeleton className="h-3 w-72 max-w-[80%] rounded" />
      </div>
      {/* The margin of the added line stays on a wide screen, as in the row itself. */}
      <div className="mt-1">
        <div className={cn('flex items-center sm:hidden', last)}>
          <Skeleton className="h-3.5 w-12 rounded" />
        </div>
      </div>
    </div>
  );
}

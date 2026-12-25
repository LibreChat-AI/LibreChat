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
  /** Lines of description under the name. */
  lines?: 1 | 2;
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
              <div className="flex h-lh items-center">
                <Skeleton className="h-3 w-4/5 rounded" />
              </div>
              {lines === 2 && (
                <div className="flex h-lh items-center">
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

function Cell({ className }: { className: string }) {
  return (
    <div className={cn('shrink-0', className)}>
      <Skeleton className="h-3 w-14 rounded" />
    </div>
  );
}

/** What a listing table shows while it loads: rows of a mark, a name over its summary, a date.
 *  A phone has no room for the date and puts the kind under the summary. */
export function TableSkeletons({
  count = 6,
  listing = false,
}: {
  count?: number;
  /** Also keeps the places of a listing's kind, category, author and installs. */
  listing?: boolean;
}) {
  return (
    <div className="flex flex-col" aria-hidden="true">
      {Array.from({ length: count }, (_, index) => (
        <div key={index} className="flex h-[4.5rem] items-center gap-3 px-3 sm:h-14">
          <Skeleton className="size-9 shrink-0 rounded-lg" />
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            <Skeleton className="h-3.5 w-48 max-w-[60%] rounded" />
            <Skeleton className="h-3 w-72 max-w-[80%] rounded" />
            <Skeleton className="h-4 w-12 rounded sm:hidden" />
          </div>
          {listing && (
            <>
              <Cell className="hidden w-32 sm:block" />
              <Cell className="hidden w-32 lg:block" />
              <Cell className="hidden w-36 lg:block" />
              <Cell className="hidden w-24 md:block" />
            </>
          )}
          <Cell className={listing ? 'hidden w-32 sm:block' : 'hidden sm:block'} />
        </div>
      ))}
    </div>
  );
}

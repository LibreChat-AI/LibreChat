import { Skeleton } from '@librechat/client';
import { useWorkspace } from '~/components/Workspace/presentation';

/** Mirrors the list: a grid of tiles on the page; in the sidebar the card, with key and agent
 *  badge on the first row and value and date on the second */
export default function MemoryCardSkeleton({ count = 6 }: { count?: number }) {
  const workspace = useWorkspace();
  if (workspace) {
    return (
      <div
        className="grid auto-rows-fr grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3"
        aria-hidden="true"
      >
        {Array.from({ length: count + 1 }, (_, index) => (
          <div key={index} className="border-border-light flex gap-3 rounded-2xl border p-4">
            <Skeleton className="size-10 shrink-0 rounded-xl" />
            <div className="flex min-w-0 flex-1 flex-col gap-2">
              <Skeleton className="h-4 w-2/3 rounded" />
              <Skeleton className="h-3 w-full rounded" />
              <Skeleton className="h-3 w-1/2 rounded" />
            </div>
          </div>
        ))}
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-2" aria-hidden="true">
      {Array.from({ length: count }, (_, i) => (
        <div key={i} className="rounded-lg px-3 py-2.5">
          <div className="flex items-center gap-2">
            <Skeleton className="h-4 w-32 rounded" />
            <Skeleton className="h-4 w-16 rounded-full" />
          </div>
          <div className="mt-1.5 flex items-baseline gap-2">
            <Skeleton className="h-4 flex-1 rounded" />
            <Skeleton className="h-3 w-20 shrink-0 rounded" />
          </div>
        </div>
      ))}
    </div>
  );
}

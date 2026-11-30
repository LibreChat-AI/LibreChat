import { Skeleton } from '@librechat/client';
import { useWorkspace } from '~/components/Workspace/presentation';

/** Mirrors what the list will show: a grid of tiles on the page, and in the sidebar the
 *  healthy schedule row, a state marker, a title line with its trailing state, and one
 *  detail line beside the row's actions. */
export default function ScheduleCardSkeleton({ count = 5 }: { count?: number }) {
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
      {Array.from({ length: count }, (_, index) => (
        <div key={index} className="rounded-lg bg-transparent px-3 py-2.5">
          <div className="flex items-start gap-2.5">
            <Skeleton className="mt-1.5 size-2 shrink-0 rounded-full" />
            <div className="min-w-0 flex-1">
              <div className="flex items-baseline gap-2">
                <Skeleton className="h-5 min-w-0 flex-1 rounded" />
                <Skeleton className="h-3 w-12 shrink-0 rounded" />
              </div>
              <div className="mt-0.5 flex items-center gap-2">
                <Skeleton className="h-3.5 min-w-0 flex-1 rounded" />
                <Skeleton className="h-6 w-11 shrink-0 rounded-full" />
                <Skeleton className="size-7 shrink-0 rounded-md" />
              </div>
            </div>
          </div>
        </div>
      ))}
    </div>
  );
}

import { Skeleton } from '@librechat/client';

/** What the files show while they load: rows of a name over its type and size. */
export const FilesSkeleton = () => (
  <div className="flex flex-col gap-1" role="status" aria-busy="true">
    {[0, 1, 2].map((index) => (
      <div key={index} className="flex items-center gap-3 px-2 py-1.5" aria-hidden="true">
        <Skeleton className="size-4 shrink-0 rounded" />
        <div className="min-w-0 flex-1">
          <div className="flex h-5 items-center">
            <Skeleton className="h-3.5 w-32 rounded" />
          </div>
          <div className="flex h-4 items-center">
            <Skeleton className="h-3 w-24 rounded" />
          </div>
        </div>
      </div>
    ))}
  </div>
);

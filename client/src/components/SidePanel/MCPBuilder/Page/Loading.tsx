import { Skeleton } from '@librechat/client';

/** The page's own outline while the servers load, so nothing jumps when they arrive. */
export default function Loading() {
  return (
    <div data-page-columns="" aria-hidden="true">
      <div data-page-main="">
        <div className="flex flex-col gap-4">
          <Skeleton className="h-6 w-24 rounded-lg" />
          <Skeleton className="h-16 w-full rounded-lg" />
          <Skeleton className="h-20 w-full rounded-lg" />
        </div>
        <div className="flex flex-col gap-4">
          <Skeleton className="h-6 w-28 rounded-lg" />
          <Skeleton className="h-10 w-full rounded-lg" />
          <Skeleton className="h-10 w-full rounded-lg" />
        </div>
      </div>
      <div data-page-side="">
        <div className="flex flex-col gap-4">
          <Skeleton className="h-6 w-28 rounded-lg" />
          <Skeleton className="h-10 w-full rounded-lg" />
          <Skeleton className="h-10 w-full rounded-lg" />
        </div>
        <div className="flex flex-col gap-4">
          <Skeleton className="h-6 w-20 rounded-lg" />
          <Skeleton className="h-10 w-full rounded-lg" />
        </div>
      </div>
    </div>
  );
}

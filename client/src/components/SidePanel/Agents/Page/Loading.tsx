import { Skeleton } from '@librechat/client';

/** The page's own outline while the agent loads, so nothing jumps when it arrives. */
export default function Loading() {
  return (
    <div data-page-columns="" aria-hidden="true">
      <div data-page-main="">
        <div className="flex flex-col gap-4">
          <Skeleton className="h-6 w-24 rounded-lg" />
          <div className="flex items-end gap-4">
            <Skeleton className="size-14 shrink-0 rounded-full" />
            <Skeleton className="h-10 flex-1 rounded-lg" />
            <Skeleton className="h-10 w-48 rounded-lg max-sm:hidden" />
          </div>
          <Skeleton className="h-10 w-full rounded-lg" />
        </div>
        <div className="flex flex-col gap-4">
          <Skeleton className="h-6 w-24 rounded-lg" />
          <Skeleton className="h-10 w-full rounded-lg" />
          <Skeleton className="h-72 w-full rounded-lg" />
        </div>
      </div>
      <div data-page-side="">
        <div className="flex flex-col gap-4">
          <Skeleton className="h-6 w-28 rounded-lg" />
          <Skeleton className="h-10 w-full rounded-lg" />
          <Skeleton className="h-10 w-full rounded-lg" />
          <Skeleton className="h-10 w-full rounded-lg" />
        </div>
        <div className="flex flex-col gap-4">
          <Skeleton className="h-6 w-20 rounded-lg" />
          <Skeleton className="h-10 w-full rounded-lg" />
          <Skeleton className="h-10 w-full rounded-lg" />
        </div>
      </div>
    </div>
  );
}

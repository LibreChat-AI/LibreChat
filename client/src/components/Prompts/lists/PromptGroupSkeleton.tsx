import { Skeleton } from '@librechat/client';
import { useWorkspace } from '~/components/Workspace/presentation';
import { TileSkeletons } from '~/components/Workspace/Skeletons';

/** Mirrors the list: tiles on the page, the name over its one-liner in the side panel */
export default function PromptGroupSkeleton({ count = 5 }: { count?: number }) {
  const workspace = useWorkspace();
  if (workspace) {
    return <TileSkeletons />;
  }
  return (
    <div className="flex flex-col gap-0.5" aria-hidden="true">
      {Array.from({ length: count }, (_, i) => (
        <div key={i} className="flex items-start gap-2.5 px-3 py-2.5">
          <Skeleton className="mt-0.5 size-4 shrink-0 rounded" />
          <div className="flex min-w-0 flex-1 flex-col gap-2 py-0.5">
            <Skeleton className="h-3.5 w-1/2 rounded" />
            <Skeleton className="h-3 w-full rounded" />
          </div>
        </div>
      ))}
    </div>
  );
}

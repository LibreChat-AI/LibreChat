import { Skeleton } from '@librechat/client';
import { useWorkspace } from '~/components/Workspace/presentation';
import { TileSkeletons } from '~/components/Workspace/Skeletons';

/** Mirrors the list: a grid of tiles on the page; in the sidebar the card, a drag handle and
 *  then the tag name */
export default function BookmarkCardSkeleton({ count = 6 }: { count?: number }) {
  const workspace = useWorkspace();
  if (workspace) {
    return <TileSkeletons lines={1} meta />;
  }
  return (
    <div className="flex flex-col gap-2" aria-hidden="true">
      {Array.from({ length: count }, (_, i) => (
        <div key={i} className="flex items-center gap-2 rounded-lg px-3 py-2.5">
          <Skeleton className="size-4 shrink-0 rounded" />
          <Skeleton className="h-4 min-w-0 flex-1 rounded" />
        </div>
      ))}
    </div>
  );
}

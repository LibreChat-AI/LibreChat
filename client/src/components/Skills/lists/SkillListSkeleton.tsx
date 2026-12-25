import { Skeleton } from '@librechat/client';
import { useWorkspace } from '~/components/Workspace/presentation';
import { TileSkeletons } from '~/components/Workspace/Skeletons';

/** Mirrors the list: tiles on the page, compact single-line rows in the side panel */
export default function SkillListSkeleton({ count = 5 }: { count?: number }) {
  const workspace = useWorkspace();
  if (workspace) {
    return <TileSkeletons />;
  }
  return (
    <div className="flex flex-col gap-1" aria-hidden="true">
      {Array.from({ length: count }, (_, i) => (
        <div key={i} className="flex h-9 items-center gap-3 ps-3">
          <Skeleton className="size-6 shrink-0 rounded-md" />
          <Skeleton className="h-3.5 w-3/5 rounded" />
        </div>
      ))}
    </div>
  );
}

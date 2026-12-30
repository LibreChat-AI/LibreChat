import { Skeleton } from '@librechat/client';
import { cn } from '~/utils';

function Card({ className, children }: { className?: string; children: React.ReactNode }) {
  return (
    <div className={cn('border-border-light flex flex-col gap-4 rounded-xl border p-4', className)}>
      {children}
    </div>
  );
}

/** The page's own outline while the agent loads, so nothing jumps when it arrives. */
export default function Loading() {
  return (
    <div data-agent-columns="" aria-hidden="true">
      <div data-agent-column="lead">
        <Card>
          <div className="flex items-center gap-4">
            <Skeleton className="size-14 shrink-0 rounded-full" />
            <Skeleton className="h-10 flex-1 rounded-lg" />
          </div>
          <Skeleton className="h-10 w-full rounded-lg" />
          <Skeleton className="h-16 w-full rounded-lg" />
        </Card>
        <Card>
          <Skeleton className="h-10 w-full rounded-lg" />
          <Skeleton className="h-10 w-full rounded-lg" />
        </Card>
      </div>
      <div data-agent-column="rest">
        <Card className="flex-1">
          <Skeleton className="h-6 w-28 rounded-lg" />
          <Skeleton className="h-10 w-full rounded-lg" />
        </Card>
      </div>
      <div data-agent-column="main">
        <Card className="flex-1">
          <Skeleton className="h-6 w-28 rounded-lg" />
          <Skeleton className="min-h-(--agent-instructions-min) w-full flex-1 rounded-lg" />
        </Card>
        <Card>
          <Skeleton className="h-6 w-40 rounded-lg" />
          <Skeleton className="h-10 w-full rounded-lg" />
        </Card>
        <Card>
          <Skeleton className="h-6 w-20 rounded-lg" />
          <Skeleton className="h-10 w-full rounded-lg" />
          <Skeleton className="h-10 w-full rounded-lg" />
        </Card>
      </div>
    </div>
  );
}

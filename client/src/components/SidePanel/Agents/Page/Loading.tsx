import { Skeleton } from '@librechat/client';
import { cn } from '~/utils';
import Card from './Card';

/** Match the page's minimum touch target, including the actions in section headings. */
function Control({ className = 'h-10' }: { className?: string }) {
  return <Skeleton data-agent-control="" className={cn('rounded-lg max-md:min-h-11', className)} />;
}

function Field({
  children,
  identifier = false,
}: {
  children?: React.ReactNode;
  identifier?: boolean;
}) {
  return (
    <div data-agent-field={identifier ? 'identifier' : ''} className="flex min-w-0 flex-col gap-2">
      <Skeleton className="h-5 w-16 rounded-lg" />
      {children ?? <Control />}
    </div>
  );
}

function List() {
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <Control className="h-8 w-20" />
      <Skeleton className="h-14 w-full rounded-lg" />
    </div>
  );
}

/** The page's own outline while the agent loads, so nothing jumps when it arrives. */
export default function Loading({
  channels,
  remote,
  address,
}: {
  channels: boolean;
  remote: boolean;
  address: boolean;
}) {
  return (
    <div data-agent-columns="" aria-hidden="true">
      <div data-agent-column="lead">
        <Card>
          <div data-agent-avatar="" className="flex items-center gap-2">
            <Skeleton className="size-14 shrink-0 rounded-full" />
            <div className="flex flex-1 flex-col gap-2">
              <Skeleton className="h-5 w-16 rounded-lg" />
              <Control />
            </div>
          </div>
          <Field />
          <Field>
            <Skeleton className="my-px h-14 rounded-lg" />
          </Field>
        </Card>
        <Card>
          {remote && <Field />}
          <Field />
          <Control className="h-9 w-full max-md:my-px" />
          <Skeleton className="h-5 w-28 rounded-lg" />
          <Control className="h-6 w-full" />
          <Control className="h-6 w-full" />
        </Card>
      </div>
      <div data-agent-column="main">
        <Card grow>
          <Control className="h-8 w-28" />
          <Skeleton className="min-h-(--agent-instructions-min) w-full flex-1 rounded-lg" />
        </Card>
        <Card>
          <Skeleton className="h-8 w-40 rounded-lg" />
          <Control className="h-9 w-full" />
        </Card>
        <Card>
          <div className="@container">
            <div className="grid gap-2 @[34rem]:grid-cols-2 @[34rem]:gap-x-8">
              <List />
              <List />
            </div>
          </div>
          <List />
        </Card>
        {channels && (
          <Card>
            <List />
          </Card>
        )}
      </div>
      <div data-agent-column="rest">
        <Card grow>
          <List />
          <div data-agent-details="" className="flex flex-col gap-2">
            <Skeleton className="h-5 w-28 rounded-lg" />
            <Control />
            <Control />
            <Field />
            <Field identifier />
            {address && <Field identifier />}
          </div>
        </Card>
      </div>
    </div>
  );
}

import { Skeleton } from '@librechat/client';
import Card from './Card';

function Field({ children }: { children?: React.ReactNode }) {
  return (
    <div data-agent-field="" className="flex min-w-0 flex-col gap-2">
      <Skeleton className="h-5 w-16 rounded-lg" />
      {children ?? <Skeleton className="h-10 rounded-lg" />}
    </div>
  );
}

function List() {
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <Skeleton className="h-8 w-20 rounded-lg" />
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
              <Skeleton className="h-10 rounded-lg" />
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
          <Skeleton className="h-9 w-full rounded-lg" />
          <Skeleton className="h-5 w-28 rounded-lg" />
          <Skeleton className="h-6 w-full rounded-lg" />
          <Skeleton className="h-6 w-full rounded-lg" />
        </Card>
      </div>
      <div data-agent-column="main">
        <Card grow>
          <Skeleton className="h-8 w-28 rounded-lg" />
          <Skeleton className="min-h-(--agent-instructions-min) w-full flex-1 rounded-lg" />
        </Card>
        <Card>
          <Skeleton className="h-8 w-40 rounded-lg" />
          <Skeleton className="h-9 w-full rounded-lg" />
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
          <Skeleton className="h-5 w-28 rounded-lg" />
          <Skeleton className="h-9 w-full rounded-lg" />
          <Skeleton className="h-9 w-full rounded-lg" />
          <Field>
            <Skeleton className="h-9 rounded-lg" />
          </Field>
          <Field>
            <Skeleton className="h-9 rounded-lg" />
          </Field>
          {address && (
            <Field>
              <Skeleton className="h-9 rounded-lg" />
            </Field>
          )}
        </Card>
      </div>
    </div>
  );
}

import { useTranslation } from 'react-i18next';
import { Chip, Button, OGDialog, OGDialogTemplate } from '@librechat/client';
import type { EventActivityPage, EventActivity, AgentEventType } from 'librechat-data-provider';
import type { UseInfiniteQueryResult } from '@tanstack/react-query';
import type { MutableRefObject } from 'react';
import {
  CHAT_RUNS,
  skipLabels,
  eventLabels,
  reasonLabels,
  replyLabel,
  outcomeLabels,
  activityRunLabels,
} from './labels';
import { useEventActivity, useEventActivityFeed } from '~/data-provider/Events';
import GuardedLink from '~/components/Workspace/Page/GuardedLink';
import { useClockFormat, useLocalize } from '~/hooks';
import { getMessageTimestamp } from '~/utils';

type Tone = 'success' | 'warning' | 'neutral' | 'error';

/** The badge tone of what an event did, and of the run it started where one is on record. */
function toneOf(entry: EventActivity): Tone {
  if (entry.outcome === 'failed') return 'error';
  if (entry.outcome === 'skipped') return 'warning';
  if (entry.run?.status === 'success') return 'success';
  if (entry.run != null && !CHAT_RUNS.has(entry.run.status)) return 'warning';
  return 'neutral';
}

/** Why an event started nothing, in plain words; an unknown code is still shown as itself. */
function useReason() {
  const localize = useLocalize();
  return (entry: EventActivity): string | null => {
    if (entry.reason === 'condition' && entry.rule != null) {
      return localize('com_ui_events_activity_rule', { 0: entry.rule + 1 });
    }
    if (entry.reason == null) return null;
    const known = skipLabels[entry.reason];
    return known != null
      ? localize(known)
      : localize('com_ui_events_activity_reason_unknown', { 0: entry.reason });
  };
}

/** What an entry is, in words. A schedule's run is listed among events by the host. */
function nameOfEntry(type: string, localize: ReturnType<typeof useLocalize>): string {
  if (type === 'schedule') return localize('com_ui_automations_schedule_ran');
  if (type in eventLabels) return localize(eventLabels[type as AgentEventType]);
  return type;
}

/**
 * One event. In a list across subscriptions, `source` says which one it was for, as its host
 * names it (the agent's name).
 */
function Entry({ entry, source }: { entry: EventActivity; source?: string }) {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const hour12 = useClockFormat();
  const reasonOf = useReason();
  const name = nameOfEntry(entry.type, localize);
  const received = getMessageTimestamp(entry.receivedAt, i18n.language, hour12);
  const run = entry.run;
  const status =
    run != null ? localize(activityRunLabels[run.status]) : localize(outcomeLabels[entry.outcome]);
  const reason = reasonOf(entry);
  const runReason = run?.reason != null ? reasonLabels[run.reason] : undefined;
  return (
    <li
      data-testid="event-activity-entry"
      className="border-border-light border-b py-2 last:border-b-0"
    >
      <div className="flex items-baseline gap-2">
        <span
          className="text-text-primary min-w-0 flex-1 truncate text-sm font-medium"
          title={name}
        >
          {name}
        </span>
        {received != null && (
          <time
            dateTime={received.iso}
            title={received.absolute}
            className="text-text-secondary shrink-0 text-xs whitespace-nowrap"
          >
            {received.relative}
          </time>
        )}
      </div>
      {source != null && (
        <p data-testid="event-activity-source" className="text-text-secondary truncate text-xs">
          {localize('com_ui_events_activity_for', { 0: source })}
        </p>
      )}
      <p className="text-text-secondary truncate text-xs">
        {entry.url != null && entry.label != null ? (
          <a
            href={entry.url}
            target="_blank"
            rel="noreferrer"
            className="text-text-primary hover:underline"
          >
            {entry.label}
          </a>
        ) : (
          entry.label
        )}
        {entry.actor != null && ` ${localize('com_ui_events_activity_by', { 0: entry.actor })}`}
      </p>
      <div className="mt-1 flex flex-wrap items-center gap-2 text-xs">
        <Chip tone={toneOf(entry)}>{status}</Chip>
        {entry.mode != null && (
          <span className="text-text-secondary">
            {localize(
              entry.mode === 'start'
                ? 'com_ui_events_activity_start'
                : 'com_ui_events_activity_continue',
            )}
          </span>
        )}
        {run?.conversationId != null && CHAT_RUNS.has(run.status) && (
          <GuardedLink
            to={`/c/${encodeURIComponent(run.conversationId)}`}
            className="text-text-primary focus-visible:ring-text-primary rounded-sm font-medium hover:underline focus-visible:ring-2 focus-visible:outline-hidden"
          >
            {localize('com_ui_events_activity_open')}
          </GuardedLink>
        )}
      </div>
      {reason != null && <p className="text-text-secondary mt-1 text-xs">{reason}</p>}
      {runReason != null && (
        <p className="text-text-secondary mt-1 text-xs">{localize(runReason)}</p>
      )}
      {run?.reply != null && (
        <p data-testid="event-activity-reply" className="text-text-secondary mt-1 text-xs">
          {localize(replyLabel(run.reply))}
        </p>
      )}
    </li>
  );
}

function Entries({
  entries,
  nameOf,
}: {
  entries: EventActivity[];
  nameOf?: (agentId: string) => string | undefined;
}) {
  const localize = useLocalize();
  if (entries.length === 0) {
    return (
      <p className="text-text-secondary text-sm">{localize('com_ui_events_activity_empty')}</p>
    );
  }
  return (
    <ul data-testid="event-activity" aria-label={localize('com_ui_events_activity')}>
      {entries.map((entry) => (
        <Entry
          key={entry.id}
          entry={entry}
          source={
            nameOf != null && entry.agentId != null
              ? (nameOf(entry.agentId) ?? entry.agentId)
              : undefined
          }
        />
      ))}
    </ul>
  );
}

/** What a subscription's events did, the latest first, a page at a time. */
export function ActivityList({ id }: { id: string }) {
  return <Listing activity={useEventActivity(id)} />;
}

/**
 * What the latest events did across the caller's subscriptions, or across the tenant's for
 * whoever manages events, each naming the agent it was for.
 */
export function ActivityFeed({
  scope,
  nameOf,
  enabled = true,
  extra,
  more,
}: {
  scope: 'mine' | 'tenant';
  /** The name the host knows an agent by; an agent it cannot name is shown by its id. */
  nameOf: (agentId: string) => string | undefined;
  /** Whether events are read at all; without them only `extra` is listed. */
  enabled?: boolean;
  /**
   * Entries the host holds already, such as schedules' runs, listed among the events in
   * time order.
   */
  extra?: readonly EventActivity[];
  /** How to read more of `extra` where the host pages it, such as schedules' run history. */
  more?: More;
}) {
  return (
    <Listing
      activity={useEventActivityFeed(scope, enabled)}
      nameOf={nameOf}
      enabled={enabled}
      extra={extra}
      more={more}
    />
  );
}

/** A second paged source the host lists among the events. */
export type More = {
  hasNextPage?: boolean;
  isFetchingNextPage: boolean;
  fetchNextPage: () => unknown;
};

function Listing({
  activity,
  nameOf,
  enabled = true,
  extra,
  more,
}: {
  activity: UseInfiniteQueryResult<EventActivityPage>;
  nameOf?: (agentId: string) => string | undefined;
  enabled?: boolean;
  extra?: readonly EventActivity[];
  more?: More;
}) {
  const localize = useLocalize();
  const line = 'text-text-secondary text-sm';
  const moreButton = (events: boolean) =>
    (events || more?.hasNextPage === true) && (
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="mt-2"
        disabled={activity.isFetchingNextPage || more?.isFetchingNextPage === true}
        onClick={() => {
          // Both sources page back in time together, so neither runs ahead of the other.
          if (events) void activity.fetchNextPage();
          if (more?.hasNextPage === true) void more.fetchNextPage();
        }}
      >
        {localize('com_ui_events_activity_more')}
      </Button>
    );
  if (!enabled) {
    const sorted = [...(extra ?? [])].sort((a, b) => b.receivedAt.localeCompare(a.receivedAt));
    return (
      <div>
        <Entries entries={sorted} nameOf={nameOf} />
        {moreButton(false)}
      </div>
    );
  }
  if (activity.isLoading) {
    return (
      <p role="status" className={line}>
        {localize('com_ui_events_activity_loading')}
      </p>
    );
  }
  if (activity.isError) {
    return (
      <p role="alert" className="text-text-destructive flex items-center gap-2 text-sm">
        <span>{localize('com_ui_events_activity_error')}</span>
        <Button
          type="button"
          variant="link"
          size="xs"
          disabled={activity.isFetching}
          onClick={() => void activity.refetch()}
        >
          {localize('com_ui_retry')}
        </Button>
      </p>
    );
  }
  const loaded = activity.data?.pages.flatMap((page) => page.activity) ?? [];
  const entries =
    extra == null || extra.length === 0
      ? loaded
      : [...loaded, ...extra].sort((a, b) => b.receivedAt.localeCompare(a.receivedAt));
  return (
    <div>
      <Entries entries={entries} nameOf={nameOf} />
      {moreButton(activity.hasNextPage === true)}
    </div>
  );
}

export default function ActivityDialog({
  id,
  open,
  onOpenChange,
  triggerRef,
}: {
  id: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  triggerRef: MutableRefObject<HTMLButtonElement | null>;
}) {
  const localize = useLocalize();
  return (
    <OGDialog open={open} onOpenChange={onOpenChange} triggerRef={triggerRef}>
      <OGDialogTemplate
        title={localize('com_ui_events_activity_title')}
        description={localize('com_ui_events_activity_description')}
        className="w-11/12 max-w-lg"
        main={
          <div className="max-h-[60vh] overflow-y-auto">{open && <ActivityList id={id} />}</div>
        }
      />
    </OGDialog>
  );
}

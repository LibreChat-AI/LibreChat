import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Chip, Button, OGDialog, OGDialogTemplate } from '@librechat/client';
import type { EventActivity, AgentEventType } from 'librechat-data-provider';
import type { MutableRefObject } from 'react';
import {
  CHAT_RUNS,
  skipLabels,
  eventLabels,
  reasonLabels,
  outcomeLabels,
  activityRunLabels,
} from './labels';
import { useEventActivity } from '~/data-provider/Events';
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

function Entry({ entry }: { entry: EventActivity }) {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const hour12 = useClockFormat();
  const reasonOf = useReason();
  const name =
    entry.type in eventLabels ? localize(eventLabels[entry.type as AgentEventType]) : entry.type;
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
          <Link
            to={`/c/${encodeURIComponent(run.conversationId)}`}
            className="text-text-primary focus-visible:ring-text-primary rounded-sm font-medium hover:underline focus-visible:ring-2 focus-visible:outline-hidden"
          >
            {localize('com_ui_events_activity_open')}
          </Link>
        )}
      </div>
      {reason != null && <p className="text-text-secondary mt-1 text-xs">{reason}</p>}
      {runReason != null && (
        <p className="text-text-secondary mt-1 text-xs">{localize(runReason)}</p>
      )}
    </li>
  );
}

/** What a subscription's events did, the latest first, a page at a time. */
export function ActivityList({ id }: { id: string }) {
  const localize = useLocalize();
  const activity = useEventActivity(id);
  const line = 'text-text-secondary text-sm';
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
  const entries = activity.data?.pages.flatMap((page) => page.activity) ?? [];
  if (entries.length === 0) {
    return <p className={line}>{localize('com_ui_events_activity_empty')}</p>;
  }
  return (
    <div>
      <ul data-testid="event-activity" aria-label={localize('com_ui_events_activity')}>
        {entries.map((entry) => (
          <Entry key={entry.id} entry={entry} />
        ))}
      </ul>
      {activity.hasNextPage === true && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="mt-2"
          disabled={activity.isFetchingNextPage}
          onClick={() => void activity.fetchNextPage()}
        >
          {localize('com_ui_events_activity_more')}
        </Button>
      )}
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

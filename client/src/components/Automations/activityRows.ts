import { MANUAL_SUBSCRIPTION_EVENT } from 'librechat-data-provider';
import type {
  AgentEventType,
  ConnectionProvider,
  EventActivity,
  ScheduleRunStatus,
  TSchedule,
  TScheduleRunEntry,
} from 'librechat-data-provider';
import type { LocalizeFunction } from '~/common';
import type { TranslationKeys } from '~/hooks';
import {
  CHAT_RUNS,
  eventLabels,
  outcomeLabels,
  ranWithoutTools,
  replyLabel,
  runLabel,
  runReason,
  skipLabel,
  wasSkipped,
} from '~/components/SidePanel/Agents/Events/labels';
import { describeLateness } from '~/components/SidePanel/Schedules/cadence';
import { passedReason, resultWords } from './results';

export type ActivityResultFilter =
  | 'all'
  | 'progress'
  | 'success'
  | 'failed'
  | 'stopped'
  | 'skipped'
  | 'missed';
export type ActivityTone = 'success' | 'error' | 'warning' | 'neutral';

export type ActivityRow = {
  id: string;
  automationKey?: string;
  rawId?: string;
  fixedPauseRunId?: string;
  kind: 'schedule' | 'event';
  provider?: ConnectionProvider;
  name: string;
  detail: string;
  url?: string;
  linkLabel?: string;
  extraNote?: string;
  statusLabel: string;
  tone: ActivityTone;
  bucket: Exclude<ActivityResultFilter, 'all'>;
  /** When it started, or while it waits when it came due or arrived. */
  at: string;
  waits?: boolean;
  conversationId?: string;
} & Record<string, unknown>;

export function providerFromEventType(type: string): ConnectionProvider | undefined {
  const prefix = type.split('.')[0];
  if (prefix === 'github' || prefix === 'linear' || prefix === 'webhook') {
    return prefix;
  }
  return undefined;
}

export function classifyRun(run: { status: ScheduleRunStatus; reason?: string; stopped?: true }): {
  tone: ActivityTone;
  bucket: ActivityRow['bucket'];
} {
  const { status } = run;
  if (run.stopped) {
    return { tone: 'neutral', bucket: 'stopped' };
  }
  if (wasSkipped(run)) {
    return { tone: 'warning', bucket: 'skipped' };
  }
  if (status === 'success') {
    return { tone: 'success', bucket: 'success' };
  }
  if (status === 'error' || status === 'interrupted' || status === 'refused') {
    return { tone: 'error', bucket: 'failed' };
  }
  if (status === 'missed') {
    return { tone: 'warning', bucket: 'missed' };
  }
  if (
    status === 'skipped_overlap' ||
    status === 'skipped_balance' ||
    status === 'skipped_cap' ||
    status === 'skipped_mcp'
  ) {
    return { tone: 'warning', bucket: 'skipped' };
  }
  return { tone: 'neutral', bucket: 'progress' };
}

/** The word for an event with no run. */
function outcomeWords({ outcome, reason }: EventActivity): TranslationKeys {
  if (reason === 'manual_unconfirmed') return 'com_ui_events_manual_start_unconfirmed';
  /* It was queued, so "Not queued" would be untrue of it. */
  if (reason === 'gave_up') return 'com_ui_events_activity_run_refused';
  return outcomeLabels[outcome];
}

function classifyEvent(
  entry: EventActivity,
  localize: LocalizeFunction,
): {
  statusLabel: string;
  tone: ActivityTone;
  bucket: ActivityRow['bucket'];
} {
  if (entry.run != null) {
    const { tone, bucket } = classifyRun(entry.run);
    return {
      statusLabel: localize(runLabel(entry.run)),
      tone: ranWithoutTools(entry.run) ? 'warning' : tone,
      bucket,
    };
  }
  const statusLabel = localize(outcomeWords(entry));
  if (entry.outcome === 'failed') {
    return { statusLabel, tone: 'error', bucket: 'failed' };
  }
  if (entry.outcome === 'skipped' || entry.outcome === 'duplicate') {
    return { statusLabel, tone: 'warning', bucket: 'skipped' };
  }
  return { statusLabel, tone: 'neutral', bucket: 'progress' };
}

function eventReason(entry: EventActivity, localize: LocalizeFunction): string | undefined {
  if (entry.reason === 'manual_unconfirmed') return undefined;
  if (entry.reason === 'condition' && entry.rule != null) {
    return localize('com_ui_events_activity_rule', { 0: entry.rule + 1 });
  }
  if (entry.reason != null) {
    const known = skipLabel(entry.reason);
    return known != null
      ? localize(known)
      : localize('com_ui_events_activity_reason_unknown', { 0: entry.reason });
  }
  const why = entry.run != null ? runReason(entry.run) : undefined;
  return why != null ? localize(why) : undefined;
}

export function buildActivityRows({
  scheduleRuns,
  schedulesById,
  eventEntries,
  nameOf,
  localize,
  locale,
}: {
  scheduleRuns: readonly TScheduleRunEntry[];
  schedulesById: ReadonlyMap<string, TSchedule>;
  eventEntries: readonly EventActivity[];
  nameOf: (agentId: string) => string | undefined;
  localize: LocalizeFunction;
  locale?: string;
}): ActivityRow[] {
  const gone = localize('com_ui_automations_schedule_deleted');
  const rows: ActivityRow[] = [];

  /** The agent's name follows the kind, where the schedule still exists. */
  const describe = (schedule?: TSchedule) =>
    [
      localize('com_ui_automations_trigger_schedule'),
      schedule != null ? nameOf(schedule.agent_id) : undefined,
    ]
      .filter(Boolean)
      .join(' · ');

  const recorded = new Set(
    scheduleRuns.map((run) => `${run.scheduleId}|${Date.parse(run.scheduledFor)}`),
  );
  for (const schedule of schedulesById.values()) {
    const at = schedule.nextRunAt;
    if (!schedule.waiting || at == null || recorded.has(`${schedule.id}|${Date.parse(at)}`)) {
      continue;
    }
    rows.push({
      id: `waiting:${schedule.id}`,
      automationKey: `schedule:${schedule.id}`,
      rawId: schedule.id,
      kind: 'schedule',
      name: schedule.name,
      detail: describe(schedule),
      statusLabel: localize(resultWords.waiting),
      tone: 'neutral',
      bucket: 'progress',
      at,
      waits: true,
    });
  }

  for (const run of scheduleRuns) {
    const at = run.firedAt ?? run.scheduledFor;
    if (!at) {
      continue;
    }
    const schedule = schedulesById.get(run.scheduleId);
    const { tone, bucket } = classifyRun(run);
    const why = passedReason(run);
    rows.push({
      id: `schedule:${run.id}`,
      automationKey: `schedule:${run.scheduleId}`,
      rawId: run.scheduleId,
      ...(schedule?.target === 'fixed' &&
        (run.status === 'requires_action' || (run.status === 'started' && !run.waiting)) && {
          fixedPauseRunId: run.id,
        }),
      kind: 'schedule',
      name: schedule?.name ?? gone,
      detail: describe(schedule),
      statusLabel: localize(runLabel(run)),
      extraNote: why != null ? localize(why) : describeLateness(run, localize, locale),
      tone,
      bucket,
      at,
      ...(run.waiting && { waits: true }),
      conversationId:
        run.conversationId != null && CHAT_RUNS.has(run.status) && !run.waiting
          ? run.conversationId
          : undefined,
    });
  }

  for (const entry of eventEntries) {
    let name = entry.type;
    if (entry.type === MANUAL_SUBSCRIPTION_EVENT) {
      name = localize('com_ui_events_manual_activity');
    } else if (entry.type in eventLabels) {
      name = localize(eventLabels[entry.type as AgentEventType]);
    }
    const agent = entry.agentId != null ? nameOf(entry.agentId) : undefined;
    const actor =
      entry.actor != null ? localize('com_ui_events_activity_by', { 0: entry.actor }) : undefined;
    const { statusLabel, tone, bucket } = classifyEvent(entry, localize);
    const notes: string[] = [];
    const reason = eventReason(entry, localize);
    if (reason != null) {
      notes.push(reason);
    }
    if (entry.run?.reply != null) {
      notes.push(localize(replyLabel(entry.run.reply)));
    }
    rows.push({
      id: `event:${entry.id}`,
      automationKey: entry.subscription != null ? `event:${entry.subscription}` : undefined,
      rawId: entry.subscription,
      kind: 'event',
      provider: providerFromEventType(entry.type),
      name,
      detail: [agent, entry.url == null ? entry.label : undefined, actor]
        .filter(Boolean)
        .join(' · '),
      url: entry.url,
      linkLabel: entry.url != null ? entry.label : undefined,
      extraNote: notes.length > 0 ? notes.join(' · ') : undefined,
      statusLabel,
      tone,
      bucket,
      at: entry.receivedAt,
      waits: entry.run == null && entry.outcome === 'queued',
      conversationId:
        entry.run?.conversationId != null && CHAT_RUNS.has(entry.run.status)
          ? entry.run.conversationId
          : undefined,
    });
  }

  return rows.sort((a, b) => b.at.localeCompare(a.at));
}

export function filterActivityRows(
  rows: readonly ActivityRow[],
  result: ActivityResultFilter,
  automation: string,
): ActivityRow[] {
  return rows.filter((row) => {
    if (result !== 'all' && row.bucket !== result) {
      return false;
    }
    if (automation !== 'all' && automation !== '') {
      if (row.automationKey === automation || row.rawId === automation) {
        return true;
      }
      return false;
    }
    return true;
  });
}

import type {
  TSchedule,
  Subscription,
  ConnectionChoice,
  ConnectionProvider,
  SubscriptionActors,
} from 'librechat-data-provider';
import type { MissingServer } from '~/components/SidePanel/Schedules/useMissingServers';
import type { GrantStanding } from '~/data-provider/Events';
import type { WeekStartDay } from '~/utils/clock';
import type { LocalizeFunction } from '~/common';
import {
  eventLabels,
  grantLabels,
  runsAsApproved,
} from '~/components/SidePanel/Agents/Events/labels';
import { describeSchedule, startsLater } from '~/components/SidePanel/Schedules/cadence';
import { scheduleRowState } from '~/components/SidePanel/Schedules/state';
import { getMessageTimestamp } from '~/utils';
import { resultWords } from './results';

export type AutomationKind = 'schedule' | 'event';

/** The longest before tool access ends that its owner is told: time to come back and renew it. */
const ENDS_SOON_MS = 24 * 3_600_000;

/** From how far ahead a start names its year: about half of one. */
const NAMES_YEAR_MS = 180 * 24 * 3_600_000;

export interface AttentionState {
  /** `success` for what works again and only has its run left to make up for. */
  tone: 'error' | 'warning' | 'success';
  label: string;
  detail: string;
}

export interface AutomationItem {
  id: string;
  kind: AutomationKind;
  name: string;
  agentId: string;
  provider?: ConnectionProvider;
  when: string;
  enabled: boolean;
  /** No run is left. Only a new time turns it on again, so nothing offers to do that alone. */
  finished?: boolean;
  attention?: AttentionState;
  /** What the list says under the name instead of a badge, which would squeeze the name out. */
  note?: string;
  /** The server a schedule's run missed or waits for; see `useMissingServers`. */
  missing?: MissingServer;
  next?: string;
  codeWorkspaces?: boolean;
  schedule?: TSchedule;
  subscription?: Subscription;
}

export interface GroupedAutomations {
  attention: AutomationItem[];
  schedules: AutomationItem[];
  events: AutomationItem[];
}

/** Derived title for an event subscription: what it is for, or its event types. */
export function subscriptionTitle(
  subscription: Pick<Subscription, 'events' | 'madeBy'>,
  localize: LocalizeFunction,
): string {
  if (subscription.madeBy === 'agent') return localize('com_ui_events_followed_title');
  return subscription.events
    .map((type) =>
      type in eventLabels ? localize(eventLabels[type as keyof typeof eventLabels]) : type,
    )
    .join(', ');
}

/** What is wrong with the server a schedule misses, or that it works again. */
function missingNote(
  { name, status, back, step }: MissingServer,
  schedule: TSchedule,
  localize: LocalizeFunction,
): string {
  if (schedule.mcpWait != null) return localize('com_ui_automations_waiting_server', { 0: name });
  if (schedule.lastRun?.status === 'skipped_mcp')
    return localize('com_ui_automations_skipped_server', { 0: name });
  if (back === true) return localize('com_ui_automations_server_back', { 0: name });
  if (step?.kind === 'configure') return localize('com_ui_automations_set_up_server', { 0: name });
  if (step?.kind === 'connect' && status === 'mcp_reauth_required')
    return localize('com_ui_automations_sign_in_server', { 0: name });
  return localize('com_ui_automations_missed_server', { 0: name });
}

/**
 * That tool access has ended, or is in the last quarter of its time and ends within a day.
 * Access given for a day would otherwise be said to end soon from the moment it was given.
 */
function accessNote(
  endsAt: number,
  givenAt: number | undefined,
  localize: LocalizeFunction,
): string | undefined {
  const left = endsAt - Date.now();
  if (left <= 0) return localize('com_ui_events_grant_expired');
  const soon = givenAt == null ? ENDS_SOON_MS : Math.min(ENDS_SOON_MS, (endsAt - givenAt) / 4);
  return left < soon ? localize('com_ui_automations_access_ends_soon') : undefined;
}

/** Whether the last run failed only because tool access had ended, and it is given again. */
function accessRestored({ enabled, accessEndsAt, lastRun }: TSchedule): boolean {
  if (!enabled || accessEndsAt == null || lastRun?.status !== 'error') return false;
  if (new Date(accessEndsAt).getTime() <= Date.now()) return false;
  const failed = (lastRun.mcp ?? []).filter((o) => o.status !== 'ready' && o.skipped !== true);
  return failed.length > 0 && failed.every((o) => o.reason === 'consent_expired');
}

export function scheduleItem(
  schedule: TSchedule,
  localize: LocalizeFunction,
  locale: string,
  hour12: boolean,
  weekStartsOn: WeekStartDay,
  missing?: MissingServer,
): AutomationItem {
  const rowState = scheduleRowState(schedule, localize);
  let attention: AttentionState | undefined;
  /** A run that failed or waits for its owner says that first, unless the server is the cause. */
  const named =
    schedule.mcpWait != null ||
    schedule.lastRun?.status === 'skipped_mcp' ||
    ((schedule.disabledReason === 'mcp_reauth_required' ||
      schedule.disabledReason === 'mcp_configuration_missing') &&
      missing?.step != null) ||
    (rowState.tone !== 'error' && rowState.tone !== 'warning')
      ? missing
      : undefined;
  const note = named == null ? undefined : missingNote(named, schedule, localize);
  if (note != null && schedule.mcpWait == null) {
    attention = { tone: named?.back === true ? 'success' : 'warning', label: note, detail: note };
  } else if (rowState.tone === 'error' && !accessRestored(schedule)) {
    attention = {
      tone: 'error',
      label:
        schedule.disabledReason === 'missed' && rowState.label != null
          ? rowState.label
          : localize(resultWords.failed),
      detail: rowState.label ?? localize('com_ui_automations_last_run_failed'),
    };
  } else if (rowState.tone === 'warning') {
    attention = {
      tone: 'warning',
      label:
        rowState.result === true && rowState.label != null
          ? rowState.label
          : localize('com_ui_automations_state_attention'),
      detail: rowState.label ?? localize('com_ui_automations_state_attention'),
    };
  }

  const access =
    attention == null && schedule.enabled && schedule.accessEndsAt != null
      ? accessNote(
          new Date(schedule.accessEndsAt).getTime(),
          schedule.accessGivenAt == null ? undefined : new Date(schedule.accessGivenAt).getTime(),
          localize,
        )
      : undefined;
  if (access != null) attention = { tone: 'warning', label: access, detail: access };

  let next: string | undefined;
  const start =
    schedule.enabled && !schedule.waiting && startsLater(schedule.startsAt)
      ? new Date(schedule.startsAt)
      : undefined;
  if (schedule.waiting) {
    next = localize(resultWords.waiting);
  } else if (start != null) {
    next = localize('com_ui_schedule_starts_on', {
      date: start.toLocaleDateString(locale, {
        month: 'short',
        day: 'numeric',
        // Where the day alone could be taken for one much sooner.
        ...(start.getTime() - Date.now() > NAMES_YEAR_MS && { year: 'numeric' }),
        timeZone: schedule.timezone,
      }),
    });
  } else if (schedule.enabled && schedule.nextRunAt != null) {
    next = getMessageTimestamp(schedule.nextRunAt, locale, hour12)?.relative;
  }

  return {
    id: schedule.id,
    kind: 'schedule',
    name: schedule.name,
    agentId: schedule.agent_id,
    note: note ?? access,
    when: describeSchedule(
      // The first day is named once, where the next run otherwise is.
      start != null && attention == null ? { ...schedule, startsAt: undefined } : schedule,
      localize,
      locale,
      hour12,
      weekStartsOn,
    ),
    enabled: schedule.enabled,
    finished: schedule.finishedAt != null,
    attention,
    missing: named,
    next: rowState.tone === 'finished' ? (rowState.label ?? undefined) : next,
    schedule,
  };
}

export function eventItem(
  subscription: Subscription,
  connections: readonly ConnectionChoice[],
  decided: readonly SubscriptionActors[] | undefined,
  connectionText: (connection: ConnectionChoice) => string,
  localize: LocalizeFunction,
  { state: grantState, endsAt, givenAt }: Partial<GrantStanding> = {},
  fault?: string,
): AutomationItem {
  const connection = connections.find((choice) => choice.id === subscription.connection);
  const undecided = decided != null && !decided.includes(subscription.actors);
  const grantWarningKey =
    grantState != null && !runsAsApproved(subscription, grantState) && grantState in grantLabels
      ? grantLabels[grantState as keyof typeof grantLabels]
      : undefined;
  let attention: AttentionState | undefined;
  const label = subscription.connectionRemoved ? localize('com_ui_events_connection_gone') : fault;
  if (label) {
    attention = { tone: 'warning', label, detail: label };
  } else if (subscription.suspended != null) {
    const count = subscription.suspended.failures;
    attention = {
      tone: 'error',
      label: localize(resultWords.failed),
      detail: localize(
        count === 1
          ? 'com_ui_automations_paused_failures_one'
          : 'com_ui_automations_paused_failures_other',
        { count },
      ),
    };
  } else if (undecided) {
    attention = {
      tone: 'warning',
      label: localize('com_ui_automations_state_attention'),
      detail: localize('com_ui_automations_state_attention'),
    };
  } else if (grantWarningKey != null) {
    attention = {
      tone: 'warning',
      label: localize(
        grantState === 'expired' ? grantWarningKey : 'com_ui_automations_state_attention',
      ),
      detail: localize(grantWarningKey),
    };
  }
  const access =
    attention == null && subscription.enabled && endsAt != null
      ? accessNote(endsAt, givenAt, localize)
      : undefined;
  if (access != null) attention = { tone: 'warning', label: access, detail: access };

  return {
    id: subscription.id,
    kind: 'event',
    name: subscriptionTitle(subscription, localize),
    agentId: subscription.agentId,
    provider: connection?.provider,
    when:
      connection != null ? connectionText(connection) : localize('com_ui_events_connection_gone'),
    enabled:
      !subscription.connectionRemoved && subscription.enabled && subscription.suspended == null,
    note: label ?? access,
    attention,
    codeWorkspaces: connection?.shape?.codeWorkspaces === true,
    subscription,
  };
}

/** Whether the line under the name asks for something, and is not only telling how it stands. */
export function noteWarns({ note, attention, missing }: AutomationItem): boolean {
  return note != null && attention != null && missing?.back !== true;
}

export function groupItems(items: readonly AutomationItem[]): GroupedAutomations {
  const attention: AutomationItem[] = [];
  const schedules: AutomationItem[] = [];
  const events: AutomationItem[] = [];
  for (const item of items) {
    if (item.attention != null) {
      attention.push(item);
    } else if (item.kind === 'schedule') {
      schedules.push(item);
    } else {
      events.push(item);
    }
  }
  return { attention, schedules, events };
}

export function filterItems(
  items: readonly AutomationItem[],
  query: string,
  nameOf: (agentId: string) => string,
  agentFilter?: string | null,
): AutomationItem[] {
  const normalized = query.trim().toLowerCase();
  return items.filter((item) => {
    if (agentFilter != null && agentFilter !== '' && item.agentId !== agentFilter) {
      return false;
    }
    if (normalized === '') {
      return true;
    }
    const haystack = `${item.name} ${nameOf(item.agentId)} ${item.when}`.toLowerCase();
    return haystack.includes(normalized);
  });
}

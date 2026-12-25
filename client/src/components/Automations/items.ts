import type {
  TSchedule,
  RunGrantView,
  Subscription,
  ConnectionChoice,
  ConnectionProvider,
  SubscriptionActors,
} from 'librechat-data-provider';
import type { WeekStartDay } from '~/utils/clock';
import type { LocalizeFunction } from '~/common';
import {
  eventLabels,
  grantLabels,
  runsAsApproved,
} from '~/components/SidePanel/Agents/Events/labels';
import { describeCadence } from '~/components/SidePanel/Schedules/cadence';
import { scheduleRowState } from '~/components/SidePanel/Schedules/state';
import { getMessageTimestamp } from '~/utils';
import { resultWords } from './results';

export type AutomationKind = 'schedule' | 'event';

export interface AttentionState {
  tone: 'error' | 'warning';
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
  /** What a narrow row says under the name instead of a badge, which would squeeze the name out. */
  note?: string;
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

export function scheduleItem(
  schedule: TSchedule,
  localize: LocalizeFunction,
  locale: string,
  hour12: boolean,
  weekStartsOn: WeekStartDay,
  /** The server the row is to name, by the name to show; see `useMissingServers`. */
  missing?: string,
): AutomationItem {
  const rowState = scheduleRowState(schedule, localize);
  let attention: AttentionState | undefined;
  let note: string | undefined;
  if (rowState.tone === 'error') {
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
  } else if (missing != null && schedule.mcpWait == null) {
    note = localize('com_ui_automations_missed_server', { 0: missing });
    attention = { tone: 'warning', label: note, detail: note };
  }

  if (schedule.mcpWait != null) {
    note = localize('com_ui_automations_waiting_server', {
      0: missing ?? schedule.mcpWait.servers[0],
    });
  } else if (missing != null && schedule.lastRun?.status === 'skipped_mcp') {
    note = localize('com_ui_automations_skipped_server', { 0: missing });
  }

  let next: string | undefined;
  if (schedule.waiting) {
    next = localize(resultWords.waiting);
  } else if (schedule.enabled && schedule.nextRunAt != null) {
    next = getMessageTimestamp(schedule.nextRunAt, locale, hour12)?.relative;
  }

  return {
    id: schedule.id,
    kind: 'schedule',
    name: schedule.name,
    agentId: schedule.agent_id,
    note,
    when: describeCadence(
      schedule.cadence,
      localize,
      locale,
      hour12,
      weekStartsOn,
      schedule.timezone,
    ),
    enabled: schedule.enabled,
    finished: schedule.finishedAt != null,
    attention,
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
  grantState?: RunGrantView['state'],
): AutomationItem {
  const connection = connections.find((choice) => choice.id === subscription.connection);
  const undecided = decided != null && !decided.includes(subscription.actors);
  const grantWarningKey =
    grantState != null && !runsAsApproved(subscription, grantState) && grantState in grantLabels
      ? grantLabels[grantState as keyof typeof grantLabels]
      : undefined;
  let attention: AttentionState | undefined;
  if (subscription.suspended != null) {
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
      label: localize('com_ui_automations_state_attention'),
      detail: localize(grantWarningKey),
    };
  }

  return {
    id: subscription.id,
    kind: 'event',
    name: subscriptionTitle(subscription, localize),
    agentId: subscription.agentId,
    provider: connection?.provider,
    when:
      connection != null ? connectionText(connection) : localize('com_ui_events_connection_gone'),
    enabled: subscription.enabled && subscription.suspended == null,
    attention,
    codeWorkspaces: connection?.shape?.codeWorkspaces === true,
    subscription,
  };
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

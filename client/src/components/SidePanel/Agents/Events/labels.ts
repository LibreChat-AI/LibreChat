import { isAxiosError } from 'axios';
import type {
  SubscriptionFilterKey,
  ScheduleRunStatus,
  SubscriptionActors,
  AgentEventType,
  RunGrantView,
} from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';

/** Each catalog event, as an owner reads it. */
export const eventLabels: Record<AgentEventType, TranslationKeys> = {
  'github.pull_request_review.submitted': 'com_ui_events_type_review',
  'github.pull_request_review_comment.created': 'com_ui_events_type_review_comment',
  'github.issue_comment.created': 'com_ui_events_type_comment',
  'github.check_suite.completed': 'com_ui_events_type_checks',
  'github.pull_request.closed': 'com_ui_events_type_closed',
  'webhook.received': 'com_ui_events_type_webhook',
  'linear.issue.create': 'com_ui_events_type_issue_created',
  'linear.issue.update': 'com_ui_events_type_issue_updated',
  'linear.comment.create': 'com_ui_events_type_issue_comment',
};

/** Each filter dimension's field, as an owner reads it. */
export const filterLabels: Record<SubscriptionFilterKey, TranslationKeys> = {
  repositories: 'com_ui_events_filter_repositories',
  branches: 'com_ui_events_filter_branches',
  labels: 'com_ui_events_filter_labels',
  types: 'com_ui_events_filter_types',
  teams: 'com_ui_events_filter_teams',
  states: 'com_ui_events_filter_states',
};

/** How a dimension's entries are written, where that is not a plain list of names. */
export const filterNotes: Partial<Record<SubscriptionFilterKey, TranslationKeys>> = {
  types: 'com_ui_events_filter_types_note',
  teams: 'com_ui_events_filter_teams_note',
  states: 'com_ui_events_filter_states_note',
};

export const actorLabels: Record<SubscriptionActors, TranslationKeys> = {
  linked: 'com_ui_events_actors_linked',
  write: 'com_ui_events_actors_write',
  any: 'com_ui_events_actors_any',
};

/**
 * What a subscription's grant means for its runs, or nothing when they may use what the owner
 * allowed. A subscription with no grant still runs, with none of the agent's tools.
 */
export const grantLabels: Partial<Record<RunGrantView['state'], TranslationKeys>> = {
  missing: 'com_ui_events_needs_grant',
  changed: 'com_ui_events_needs_regrant',
  expired: 'com_ui_events_grant_expired',
  revoked: 'com_ui_events_needs_grant',
};

/** What the latest event did for a subscription, as its card says it. */
export const runLabels: Record<ScheduleRunStatus, TranslationKeys> = {
  started: 'com_ui_events_run_started',
  requires_action: 'com_ui_events_run_waiting',
  success: 'com_ui_events_run_success',
  error: 'com_ui_events_run_error',
  interrupted: 'com_ui_events_run_interrupted',
  skipped_overlap: 'com_ui_events_run_skipped',
  skipped_balance: 'com_ui_events_run_skipped_balance',
  skipped_cap: 'com_ui_events_run_skipped_cap',
  refused: 'com_ui_events_run_refused',
};

/**
 * Why a run ended as it did, for the server's codes that say more than the status does. A
 * code with no words here is not shown: the status still is.
 */
export const reasonLabels: Record<string, TranslationKeys> = {
  binding_mismatch: 'com_ui_events_reason_changed',
  provider_missing: 'com_ui_events_reason_connection',
  rbac_denied: 'com_ui_events_reason_access',
  dependency_unavailable: 'com_ui_events_reason_unavailable',
  approval_expired: 'com_ui_events_reason_approval_expired',
  stopped: 'com_ui_events_reason_stopped',
  step_limit: 'com_ui_events_reason_step_limit',
  error_response: 'com_ui_events_reason_error_response',
};

const errorLabels: Record<string, TranslationKeys> = {
  subscription_invalid: 'com_ui_events_error_invalid',
  subscription_placeholder: 'com_ui_events_error_placeholder',
  subscription_not_found: 'com_ui_events_error_not_found',
  subscription_conflict: 'com_ui_events_error_conflict',
  agent_unavailable: 'com_ui_events_error_agent',
  connection_not_found: 'com_ui_events_error_connection',
};

/** Only the server's stable codes are shown; its text never is. */
export function eventErrorLabel(error: unknown): TranslationKeys {
  const code = isAxiosError<{ code?: unknown }>(error) ? error.response?.data?.code : undefined;
  return (typeof code === 'string' && errorLabels[code]) || 'com_ui_events_error';
}

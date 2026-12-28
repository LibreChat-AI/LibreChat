import { isAxiosError } from 'axios';
import { MAX_RUN_GRANT_ITEMS, hasNothingToGrant, watchHolds } from 'librechat-data-provider';
import type {
  RunGrantFailureReason,
  EventActivityOutcome,
  EventActivityReason,
  SubscriptionFilterKey,
  SubscriptionGroupBy,
  ConnectionProvider,
  ConditionOp,
  ScheduleRunStatus,
  SubscriptionActors,
  Subscription,
  AgentEventType,
  RunGrantView,
  WatchHold,
  SubscriptionRun,
  SubscriptionRunReply,
  WatchPause,
} from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import { passedReason, passedReasonLabels, resultWords } from '~/components/Automations/results';
import { hookRefusal, needLabels } from '~/components/Events/needs';

/**
 * The words for one grouping on one provider: what an option reads as, the sentence that says
 * what it does, and the card's summary. An issue tracker's item is an issue, and its repository
 * is a team; every other provider reads as a repository host.
 */
interface GroupWords {
  label: TranslationKeys;
  note: TranslationKeys;
  summary: TranslationKeys;
}

export function groupWords(by: SubscriptionGroupBy, provider: ConnectionProvider): GroupWords {
  const linear = provider === 'linear';
  switch (by) {
    case 'item':
      return {
        label: linear ? 'com_ui_events_group_item_linear' : 'com_ui_events_group_item_github',
        note: 'com_ui_events_group_item_note',
        summary: linear
          ? 'com_ui_events_group_summary_item_linear'
          : 'com_ui_events_group_summary_item_github',
      };
    case 'repository':
      return {
        label: linear
          ? 'com_ui_events_group_repository_linear'
          : 'com_ui_events_group_repository_github',
        note: 'com_ui_events_group_repository_note',
        summary: linear
          ? 'com_ui_events_group_summary_repository_linear'
          : 'com_ui_events_group_summary_repository_github',
      };
    case 'single':
      return {
        label: 'com_ui_events_group_single',
        note: 'com_ui_events_group_single_note',
        summary: 'com_ui_events_group_summary_single',
      };
    default:
      return {
        label: 'com_ui_events_group_event',
        note: 'com_ui_events_group_event_note',
        summary: 'com_ui_events_group_summary_event',
      };
  }
}

/** Each catalog event, as an owner reads it. */
export const eventLabels: Record<AgentEventType, TranslationKeys> = {
  'github.pull_request_review.submitted': 'com_ui_events_type_review',
  'github.pull_request_review_comment.created': 'com_ui_events_type_review_comment',
  'github.issue_comment.created': 'com_ui_events_type_comment',
  'github.check_suite.completed': 'com_ui_events_type_checks',
  'github.pull_request.closed': 'com_ui_events_type_closed',
  'github.issues.opened': 'com_ui_events_type_github_issue_opened',
  'github.issues.reopened': 'com_ui_events_type_github_issue_reopened',
  'github.issues.commented': 'com_ui_events_type_issue_comment',
  'webhook.received': 'com_ui_events_type_webhook',
  'linear.issue.create': 'com_ui_events_type_issue_created',
  'linear.issue.update': 'com_ui_events_type_issue_updated',
  'linear.comment.create': 'com_ui_events_type_issue_comment',
  'linear.agent_session.created': 'com_ui_events_type_session_created',
  'linear.agent_session.prompted': 'com_ui_events_type_session_prompted',
};

/** Why a followed item brings a chat nothing for now, as its owner reads it. */
export const watchPauses: Record<WatchPause, TranslationKeys> = {
  subscription_off: 'com_ui_events_watch_paused_off',
  watching_off: 'com_ui_events_watch_paused_watching',
  unbound: 'com_ui_events_watch_paused_unbound',
  access_lost: 'com_ui_events_watch_paused_access',
  account_unlinked: 'com_ui_events_watch_paused_unlinked',
  account_unset: 'com_ui_events_watch_paused_unset',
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

/**
 * Each catalog field, by its name, as an owner reads it: in the conditions it is tested by and
 * the placeholders that insert it. A field with no words here reads as `Field`.
 */
export const fieldLabels: Record<string, TranslationKeys> = {
  repo: 'com_ui_events_field_repo',
  number: 'com_ui_events_field_number',
  actor: 'com_ui_events_field_actor',
  bot: 'com_ui_events_field_bot',
  url: 'com_ui_events_field_url',
  base: 'com_ui_events_field_base',
  sha: 'com_ui_events_field_sha',
  'review.state': 'com_ui_events_field_review_state',
  'check.conclusion': 'com_ui_events_field_check_conclusion',
  outcome: 'com_ui_events_field_outcome',
  identifier: 'com_ui_events_field_identifier',
  type: 'com_ui_events_field_type',
  title: 'com_ui_events_field_title',
  body: 'com_ui_events_field_body',
  labels: 'com_ui_events_field_labels',
  state: 'com_ui_events_field_state',
  team: 'com_ui_events_field_team',
  'actor.association': 'com_ui_events_field_actor_association',
  bytes: 'com_ui_events_field_bytes',
};

/** A field's words, or `Field` for one the labels do not name. */
export const fieldLabel = (name: string): TranslationKeys =>
  fieldLabels[name] ?? 'com_ui_events_field_fallback';

/** Each comparison, as an owner reads it between a field and a value. */
export const opLabels: Record<ConditionOp, TranslationKeys> = {
  is: 'com_ui_events_op_is',
  is_not: 'com_ui_events_op_is_not',
  in: 'com_ui_events_op_in',
  not_in: 'com_ui_events_op_not_in',
  contains: 'com_ui_events_op_contains',
  not_contains: 'com_ui_events_op_not_contains',
  like: 'com_ui_events_op_like',
  gt: 'com_ui_events_op_gt',
  lt: 'com_ui_events_op_lt',
  exists: 'com_ui_events_op_exists',
  missing: 'com_ui_events_op_missing',
};

/**
 * The values a field from a known set may take, as an owner reads them: a review's verdict, a
 * check suite's result, an author's relation to the repository. The stored value stays the
 * provider's; one not listed here is shown as it is.
 */
export const valueLabels: Partial<Record<string, TranslationKeys>> = {
  approved: 'com_ui_events_value_approved',
  changes_requested: 'com_ui_events_value_changes_requested',
  commented: 'com_ui_events_value_commented',
  dismissed: 'com_ui_events_value_dismissed',
  success: 'com_ui_events_value_success',
  failure: 'com_ui_events_value_failure',
  neutral: 'com_ui_events_value_neutral',
  cancelled: 'com_ui_events_value_cancelled',
  skipped: 'com_ui_events_value_skipped',
  timed_out: 'com_ui_events_value_timed_out',
  action_required: 'com_ui_events_value_action_required',
  stale: 'com_ui_events_value_stale',
  startup_failure: 'com_ui_events_value_startup_failure',
  owner: 'com_ui_events_value_owner',
  member: 'com_ui_events_value_member',
  collaborator: 'com_ui_events_value_collaborator',
  contributor: 'com_ui_events_value_contributor',
  first_time_contributor: 'com_ui_events_value_first_time_contributor',
  first_timer: 'com_ui_events_value_first_timer',
  mannequin: 'com_ui_events_value_mannequin',
  none: 'com_ui_events_value_none',
  merged: 'com_ui_events_value_merged',
  closed: 'com_ui_events_value_closed',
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

/**
 * Whether a subscription runs without tools as someone approved: the agent set it up from a
 * chat, and nobody has allowed any since. That is no fault to warn about.
 */
export function runsAsApproved(
  { madeBy }: Pick<Subscription, 'madeBy'>,
  state: RunGrantView['state'] | undefined,
): boolean {
  return madeBy === 'agent' && state === 'missing';
}

/**
 * The same for one grant read in full. An agent with nothing to allow runs as it is, so a
 * grant it lacks is not a warning.
 */
export function grantWarning({
  state,
  offer,
  targets,
  tools,
}: RunGrantView): TranslationKeys | undefined {
  const bare = hasNothingToGrant({ targets, tools });
  // Without an offer nothing could be read, which is not the same as nothing to allow.
  return bare && (state !== 'changed' || offer != null) ? undefined : grantLabels[state];
}

/** How one run went, by the same words in every list of runs. */
export const activityRunLabels: Record<ScheduleRunStatus, TranslationKeys> = {
  started: 'com_ui_events_activity_run_started',
  requires_action: 'com_ui_events_activity_run_waiting',
  success: resultWords.ran,
  error: resultWords.failed,
  interrupted: 'com_ui_events_activity_run_interrupted',
  skipped_overlap: resultWords.skipped,
  skipped_balance: resultWords.skipped,
  skipped_cap: resultWords.skipped,
  skipped_mcp: resultWords.skipped,
  refused: 'com_ui_events_activity_run_refused',
  missed: resultWords.missed,
};

/**
 * The runs that have a conversation worth opening: one that began. A skipped or refused
 * delivery ran nothing, so it leads nowhere even where its row names the conversation it
 * would have started or continued.
 */
export const CHAT_RUNS: ReadonlySet<ScheduleRunStatus> = new Set([
  'started',
  'requires_action',
  'success',
  'error',
  'interrupted',
]);

/**
 * Why a run ended as it did, for the server's codes that say more than the status does. A
 * code with no words here is not shown: the status still is.
 */
/** What happened to an event, as its subscription's activity names it. */
export const outcomeLabels: Record<EventActivityOutcome, TranslationKeys> = {
  pending: 'com_ui_events_activity_pending',
  queued: resultWords.waiting,
  duplicate: 'com_ui_events_activity_duplicate',
  skipped: 'com_ui_events_activity_skipped',
  failed: 'com_ui_events_activity_failed',
};

/**
 * Why an event has no run, in plain words, by the server's code. Typed by the codes the server
 * can send, so a new one does not build without its sentence. A start that was never
 * confirmed is worded as the status itself.
 */
export const skipLabels: Record<
  Exclude<EventActivityReason, 'manual_unconfirmed'>,
  TranslationKeys
> = {
  off: 'com_ui_events_skip_off',
  event: 'com_ui_events_skip_event',
  connection: 'com_ui_events_skip_connection',
  target: 'com_ui_events_skip_target',
  repository: 'com_ui_events_skip_repository',
  branch: 'com_ui_events_skip_branch',
  label: 'com_ui_events_skip_label',
  type: 'com_ui_events_skip_type',
  team: 'com_ui_events_skip_team',
  state: 'com_ui_events_skip_state',
  condition: 'com_ui_events_skip_condition',
  bot: 'com_ui_events_skip_bot',
  linked: 'com_ui_events_skip_linked',
  actor: 'com_ui_events_skip_actor',
  unknown: 'com_ui_events_skip_unknown',
  installation: 'com_ui_events_skip_installation',
  watch: 'com_ui_events_skip_watch',
  watched: 'com_ui_events_skip_watched',
  unfollowed: 'com_ui_events_skip_unfollowed',
  queue_full: 'com_ui_events_skip_queue_full',
  own: 'com_ui_events_skip_own',
  unavailable: 'com_ui_events_skip_unavailable',
  gave_up: 'com_ui_events_skip_gave_up',
};

/** The words for a reason code, or nothing for one a newer server added. */
export const skipLabel = (reason: string): TranslationKeys | undefined =>
  Object.prototype.hasOwnProperty.call(skipLabels, reason)
    ? skipLabels[reason as keyof typeof skipLabels]
    : undefined;

/** Why a run's tool access or followed item refused it, again one sentence for each code. */
const refusalLabels: Record<RunGrantFailureReason | WatchHold, TranslationKeys> = {
  consent_missing: 'com_ui_events_reason_consent_missing',
  consent_expired: 'com_ui_events_reason_consent_expired',
  consent_revoked: 'com_ui_events_reason_consent_revoked',
  binding_mismatch: 'com_ui_events_reason_changed',
  rbac_denied: 'com_ui_events_reason_access',
  tool_policy_denied: 'com_ui_events_reason_tool_policy',
  approval_required: 'com_ui_events_reason_approval_required',
  credential_missing: 'com_ui_events_reason_credential_missing',
  credential_rejected: 'com_ui_events_reason_credential_rejected',
  resource_permission_denied: 'com_ui_events_reason_resource_denied',
  provider_missing: 'com_ui_events_reason_connection',
  resource_unverified: 'com_ui_events_reason_resource_unverified',
  unsupported_mode: 'com_ui_events_reason_unsupported_mode',
  dependency_unavailable: 'com_ui_events_reason_unavailable',
  access_lost: 'com_ui_events_reason_access_lost',
  account_unlinked: 'com_ui_events_reason_account_unlinked',
  account_unset: 'com_ui_events_reason_account_unset',
};

export const reasonLabels: Record<string, TranslationKeys> = {
  ...refusalLabels,
  changed: 'com_ui_events_reason_edited',
  ...passedReasonLabels,
  project_unavailable: 'com_ui_events_project_unavailable',
  preempted: 'com_ui_events_reason_preempted',
  initialization_aborted: 'com_ui_events_reason_initialization_aborted',
  approval_expired: 'com_ui_events_reason_approval_expired',
  stopped: 'com_ui_events_reason_stopped',
  step_limit: 'com_ui_events_reason_step_limit',
  error_response: 'com_ui_events_reason_error_response',
  a2a_unavailable: 'com_error_a2a_unavailable',
  a2a_task_failed: 'com_error_a2a_task_failed',
  a2a_rejected: 'com_error_a2a_rejected',
  a2a_too_large: 'com_error_a2a_too_large',
  a2a_files_unsupported: 'com_error_a2a_files_unsupported',
  a2a_question_unsupported: 'com_error_a2a_question_unsupported',
  a2a_history_unsupported: 'com_error_a2a_history_unsupported',
  sdk_runtime_forbidden: 'com_error_sdk_runtime_forbidden',
  sdk_runtime_unavailable: 'com_error_sdk_runtime_unavailable',
  sdk_runtime_invalid: 'com_error_sdk_runtime_invalid',
  sdk_runtime_tools_unsupported: 'com_error_sdk_runtime_tools_unsupported',
  sdk_runtime_composition_unsupported: 'com_error_sdk_runtime_composition_unsupported',
};

/** Why a run went without its agent's tools, by the server's code. */
const withheldLabels: Record<string, TranslationKeys> = {
  consent_missing: 'com_ui_events_grant_missing',
  consent_expired: 'com_ui_events_grant_expired',
  consent_revoked: 'com_ui_events_withheld_revoked',
  binding_mismatch: 'com_ui_events_withheld_changed',
  rbac_denied: 'com_ui_events_withheld_access',
};

type RanRun = Pick<SubscriptionRun, 'status' | 'reason' | 'stopped' | 'withheld'> & {
  /** No process has taken the run yet. */
  waiting?: true;
};

/** The refusals that only passed an event over: an edit since, or a follow that is paused. */
const PASSED_OVER: ReadonlySet<string> = new Set(['changed', ...watchHolds]);

/** Whether a run was passed over with nothing wrong: its automation was edited after the event,
 *  the item it follows may no longer be read, or the run before it was still waiting. */
export const wasSkipped = ({ status, reason }: RanRun): boolean =>
  (status === 'refused' && reason != null && PASSED_OVER.has(reason)) ||
  reason === 'previous_waiting';

/** Whether a run finished, but without tools its agent has: never shown as one that just ran. */
export const ranWithoutTools = ({ status, withheld }: RanRun): boolean =>
  status === 'success' && withheld != null;

/** A run's result, in the words every list of runs uses. */
export const runLabel = (run: RanRun): TranslationKeys => {
  if (run.stopped) return resultWords.stopped;
  if (wasSkipped(run)) return resultWords.skipped;
  if (run.waiting) return resultWords.waiting;
  return ranWithoutTools(run) ? resultWords.withoutTools : activityRunLabels[run.status];
};

/** Why a run ended as it did, or went without tools, where the server's code has words. */
export const runReason = ({
  status,
  reason,
  stopped,
  withheld,
}: RanRun): TranslationKeys | undefined =>
  (reason != null && !stopped ? reasonLabels[reason] : undefined) ??
  (withheld != null ? withheldLabels[withheld] : undefined) ??
  passedReason({ status });

const errorLabels: Record<string, TranslationKeys> = {
  subscription_invalid: 'com_ui_events_error_invalid',
  subscription_placeholder: 'com_ui_events_error_placeholder',
  subscription_only: 'com_ui_events_error_only',
  subscription_follow_only: 'com_ui_events_error_follow_only',
  subscription_not_found: 'com_ui_events_error_not_found',
  subscription_occupied: 'com_ui_events_connection_occupied',
  subscription_conflict: 'com_ui_events_error_conflict',
  subscription_limit: 'com_ui_events_error_limit',
  subscription_grant_changed: 'com_ui_events_error_grant',
  subscription_grant_limit: 'com_ui_events_error_grant_limit',
  project_unavailable: 'com_ui_events_project_unavailable',
  project_selection_unavailable: 'com_ui_events_project_selection_unavailable',
  agent_unavailable: 'com_ui_events_error_agent',
  connection_not_found: 'com_ui_events_error_connection',
  subscription_repositories: 'com_ui_events_error_repositories',
  subscription_private_access: 'com_ui_events_private_access',
  subscription_token_access: 'com_ui_events_token_access',
  subscription_hooks: 'com_ui_events_error_hooks',
  connection_unavailable: 'com_ui_events_error_connection_unavailable',
};

/** Only the server's stable codes are shown; its text never is. */
export function eventErrorLabel(error: unknown): TranslationKeys {
  const code = isAxiosError<{ code?: unknown }>(error) ? error.response?.data?.code : undefined;
  return (typeof code === 'string' && errorLabels[code]) || 'com_ui_events_error';
}

/**
 * A refused request in words. A `subscription_hooks` refusal that names its repository or
 * organization, and what the token lacks there, says both; any other reads by its code alone.
 */
export function eventErrorMessage(
  error: unknown,
  localize: (key: TranslationKeys, values?: Record<string, string | number>) => string,
): string {
  const data = isAxiosError<{ code?: unknown; detail?: unknown }>(error)
    ? error.response?.data
    : undefined;
  const refusal = data?.code === 'subscription_hooks' ? hookRefusal(data.detail) : null;
  if (refusal?.need != null) {
    return localize('com_ui_events_error_hooks_need', {
      0: refusal.target,
      1: localize(needLabels[refusal.need]),
    });
  }
  if (refusal != null) {
    return localize('com_ui_events_error_hooks_target', { 0: refusal.target });
  }
  if (data?.code === 'subscription_grant_limit') {
    return localize('com_ui_events_error_grant_limit', { max: MAX_RUN_GRANT_ITEMS });
  }
  return localize(eventErrorLabel(error));
}

/** How posting a run's answer back went, as its owner reads it. An unknown code reads plainly. */
export function replyLabel(reply: SubscriptionRunReply): TranslationKeys {
  if (reply.code === 'stopped') return 'com_ui_events_reply_stopped';
  if (reply.status === 'sent') return 'com_ui_events_reply_sent';
  if (reply.status === 'sending') return 'com_ui_events_reply_sending';
  switch (reply.code) {
    case 'reply_forbidden':
      return 'com_ui_events_reply_failed_forbidden';
    case 'reply_missing':
      return 'com_ui_events_reply_failed_missing';
    case 'reply_limited':
      return 'com_ui_events_reply_failed_limited';
    case 'reply_unavailable':
      return 'com_ui_events_reply_failed_unavailable';
    case 'reply_empty':
      return 'com_ui_events_reply_failed_empty';
    case 'run_failed':
      return 'com_ui_events_reply_failed_run';
    default:
      return 'com_ui_events_reply_failed_generic';
  }
}

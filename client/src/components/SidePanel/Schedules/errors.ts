import { readScheduleMCPOutcomes, scheduleMCPOutcomeSchema } from 'librechat-data-provider';
import type {
  TSchedule,
  ScheduleMCPStatus,
  ScheduleMCPOutcome,
  ScheduleDisabledReason,
} from 'librechat-data-provider';
import type { MCPConnectionView } from '~/hooks/MCP/connection';
import type { TranslationKeys, useLocalize } from '~/hooks';

export const MCP_STATUS_LABELS: Record<ScheduleMCPStatus, TranslationKeys> = {
  ready: 'com_ui_schedule_mcp_ready',
  mcp_reauth_required: 'com_ui_schedule_mcp_reauth',
  mcp_configuration_missing: 'com_ui_schedule_mcp_configuration',
  mcp_permission_denied: 'com_ui_schedule_mcp_permission',
  mcp_unavailable: 'com_ui_schedule_mcp_unavailable',
};

/** Refusals the owner clears in the schedule's authorization dialog, not by reconnecting. */
const AUTHORIZATION_REASONS: ReadonlySet<ScheduleMCPOutcome['reason']> = new Set([
  'consent_missing',
  'consent_expired',
  'consent_revoked',
  'binding_mismatch',
]);

function needsScheduleAuthorization(outcome: ScheduleMCPOutcome): boolean {
  return outcome.status === 'mcp_reauth_required' && AUTHORIZATION_REASONS.has(outcome.reason);
}

/** Why a run went without a server: the schedule is on, so nothing is said about enabling it. */
const MCP_SKIPPED_LABELS: Record<Exclude<ScheduleMCPStatus, 'ready'>, TranslationKeys> = {
  mcp_reauth_required: 'com_ui_schedule_mcp_skipped_reauth',
  mcp_configuration_missing: 'com_ui_schedule_mcp_skipped_configuration',
  mcp_permission_denied: 'com_ui_schedule_mcp_skipped_permission',
  mcp_unavailable: 'com_ui_schedule_mcp_skipped_unavailable',
};

/**
 * No renewable credential is configured for unattended use: an administrator's to fix, not
 * the owner's by reconnecting. A server a run went without carries it as its reason.
 */
function needsUnattendedProvider(outcome: ScheduleMCPOutcome): boolean {
  return (
    outcome.detail === 'unattended_auth_required' ||
    (outcome.skipped === true && outcome.reason === 'provider_missing')
  );
}

/**
 * A server that exchanges the owner's sign-in had none to use, which background sign-in gives it.
 * A server that takes the user's token as its bearer is refused with a `recovery`, and stays
 * refused with a stored sign-in, so it must not be sent there.
 */
function needsBackgroundSignIn(outcome: ScheduleMCPOutcome): boolean {
  return needsUnattendedProvider(outcome) && outcome.recovery == null;
}

export function scheduleMCPStatusLabel(outcome: ScheduleMCPOutcome): TranslationKeys {
  // The way out comes first, skipped or not: authorizing the schedule and asking an
  // administrator are not what reconnecting the server does.
  if (needsBackgroundSignIn(outcome)) return 'com_ui_schedule_mcp_background_sign_in';
  if (needsUnattendedProvider(outcome)) return 'com_ui_schedule_mcp_unattended_auth';
  if (outcome.signedOut) return 'com_ui_schedule_mcp_signed_out';
  if (needsScheduleAuthorization(outcome)) return 'com_ui_schedule_mcp_authorization';
  if (outcome.skipped === true && outcome.status !== 'ready')
    return MCP_SKIPPED_LABELS[outcome.status];
  return MCP_STATUS_LABELS[outcome.status];
}

export const DISABLED_REASON_LABELS: Record<ScheduleDisabledReason, TranslationKeys> = {
  mcp_reauth_required: 'com_ui_schedule_disabled_mcp_reauth',
  mcp_configuration_missing: 'com_ui_schedule_disabled_mcp_configuration',
  mcp_permission_denied: 'com_ui_schedule_disabled_mcp_permission',
  too_many_failures: 'com_ui_schedule_disabled_too_many_failures',
  agent_deleted: 'com_ui_schedule_disabled_agent_deleted',
  invalid_schedule: 'com_ui_schedule_disabled_invalid',
  permission_revoked: 'com_ui_schedule_disabled_permission_revoked',
  insufficient_balance: 'com_ui_schedule_disabled_insufficient_balance',
  project_deleted: 'com_ui_schedule_disabled_project_deleted',
  project_required: 'com_ui_schedule_disabled_project_required',
  sign_in_required: 'com_ui_schedule_disabled_sign_in_required',
  missed: 'com_ui_schedule_disabled_missed',
};

/** Why Run now started nothing, by the server's `skipped` code. The last four turn the
 *  schedule off, so they read as its disabled reason does. */
const RUN_SKIPPED_LABELS: Record<string, TranslationKeys> = {
  overlap: 'com_ui_schedule_run_now_overlap',
  balance: 'com_ui_schedule_run_now_balance',
  capacity: 'com_ui_schedule_run_now_capacity',
  rate_limited: 'com_ui_schedule_run_now_rate_limited',
  agent_deleted: DISABLED_REASON_LABELS.agent_deleted,
  permission_revoked: DISABLED_REASON_LABELS.permission_revoked,
  project_deleted: DISABLED_REASON_LABELS.project_deleted,
  project_required: DISABLED_REASON_LABELS.project_required,
};

/** The server's own `error` text is never shown: it may carry provider or file details. */
export function scheduleRunErrorMessage(
  error: Error,
  localize: ReturnType<typeof useLocalize>,
): string {
  const skipped = (error as Error & { response?: { data?: { skipped?: string } } }).response?.data
    ?.skipped;
  return (
    scheduleMCPErrorMessage(error, localize) ??
    localize(
      (skipped != null && Object.hasOwn(RUN_SKIPPED_LABELS, skipped)
        ? RUN_SKIPPED_LABELS[skipped]
        : undefined) ?? 'com_ui_schedule_run_now_failed',
    )
  );
}

export function scheduleDisabledMCPLabel(
  reason: TSchedule['disabledReason'],
  outcomes: ScheduleMCPOutcome[],
): TranslationKeys | undefined {
  return reason === 'mcp_configuration_missing' &&
    outcomes.some((outcome) => outcome.detail === 'unattended_auth_required')
    ? 'com_ui_schedule_disabled_mcp_unattended_auth'
    : undefined;
}

export function scheduleMCPRecoveryOutcomes(
  schedule: Pick<TSchedule, 'enabled' | 'disabledReason' | 'lastRun' | 'finishedAt'>,
) {
  const reason = schedule.disabledReason;
  const preservesMCPRecovery =
    reason === 'mcp_reauth_required' ||
    reason === 'mcp_configuration_missing' ||
    reason === 'mcp_permission_denied' ||
    reason === 'too_many_failures';
  const persisted = scheduleMCPOutcomeSchema.array().safeParse(schedule.lastRun?.mcp);
  // A schedule that is on shows only what its last run went without, or was skipped for. A
  // one-time one is off once it was skipped, and still has its run to give.
  const finished = schedule.finishedAt != null && schedule.lastRun?.status === 'skipped_mcp';
  if (schedule.enabled || finished)
    return persisted.success ? persisted.data.filter((outcome) => outcome.skipped === true) : [];
  if (!preservesMCPRecovery) return [];
  return persisted.success ? persisted.data : readScheduleMCPOutcomes(schedule.lastRun?.error);
}

export type ImmediateScheduleMCPFailure = {
  outcomes: ScheduleMCPOutcome[];
  lastRunKey: string;
};

export function scheduleLastRunKey(schedule: Pick<TSchedule, 'lastRun'>): string {
  return `${schedule.lastRun?.firedAt ?? ''}:${schedule.lastRun?.status ?? ''}`;
}

/** Keeps a request-local error visible until polling reports a different run. */
export function scheduleMCPCardOutcomes(
  schedule: Pick<TSchedule, 'enabled' | 'disabledReason' | 'lastRun'>,
  immediate: ImmediateScheduleMCPFailure | null,
): ScheduleMCPOutcome[] {
  return immediate?.lastRunKey === scheduleLastRunKey(schedule)
    ? immediate.outcomes
    : scheduleMCPRecoveryOutcomes(schedule);
}

/** Whether what is missing is not the owner's to fix by connecting the server. */
const needsOtherRecovery = (outcome: ScheduleMCPOutcome): boolean =>
  outcome.status === 'ready' ||
  outcome.status === 'mcp_permission_denied' ||
  outcome.signedOut === true ||
  needsUnattendedProvider(outcome) ||
  needsScheduleAuthorization(outcome);

/** The one step with which the owner gets a server back, or none when it is not theirs. */
export function recoveryOf(
  outcome: ScheduleMCPOutcome,
): { kind: 'connect' | 'configure'; label: TranslationKeys } | undefined {
  if (needsOtherRecovery(outcome)) return;
  if (outcome.status === 'mcp_configuration_missing')
    return { kind: 'configure', label: 'com_ui_schedule_mcp_set_up' };
  return {
    kind: 'connect',
    label:
      outcome.status === 'mcp_reauth_required'
        ? 'com_ui_mcp_sign_in'
        : 'com_ui_schedule_mcp_try_again',
  };
}

/**
 * Whether a server a run went without works now, so nothing is left to fix. One that could not
 * be reached is back only once it answers: a stored sign-in says nothing about that. One that
 * was not set up is back once its settings are saved, connected right now or not.
 */
export function isServerBack(
  outcome: ScheduleMCPOutcome,
  view: Pick<MCPConnectionView, 'state' | 'canUse' | 'observation'> | undefined,
): boolean {
  if (view == null || needsOtherRecovery(outcome)) return false;
  if (outcome.status === 'mcp_unavailable') {
    return view.state === 'connected' || view.state === 'succeeded';
  }
  if (view.canUse) return true;
  if (outcome.status !== 'mcp_configuration_missing' || view.state !== 'unknown') return false;
  const { configurationState, authorizationState } = view.observation ?? {};
  return (
    configurationState === 'configured' &&
    (authorizationState === 'authorized' || authorizationState === 'not_required')
  );
}

/**
 * Whether only a run can tell if a server is back. One that connects for each request has no
 * connection to look at between runs, and trying it from here reaches nothing.
 */
export function needsRunToTell(
  outcome: ScheduleMCPOutcome,
  view: Pick<MCPConnectionView, 'state'> | undefined,
): boolean {
  return outcome.status === 'mcp_unavailable' && view?.state === 'on_demand';
}

export function scheduleMCPErrorMessage(
  error: Error,
  localize: ReturnType<typeof useLocalize>,
): string | undefined {
  const failures = scheduleMCPErrorOutcomes(error).filter((item) => item.status !== 'ready');
  if (failures.length > 0) {
    return failures
      .map((item) => `${item.server}: ${localize(scheduleMCPStatusLabel(item))}`)
      .join('; ');
  }
  const response = (
    error as Error & {
      response?: { status?: number; data?: { code?: string; skipped?: string; mcp?: object } };
    }
  ).response;
  if (response?.data?.skipped === 'sign_in_required')
    return localize('com_ui_schedule_sign_in_required');
  if (response?.data?.code === 'fixed_schedule_target_unavailable')
    return localize('com_ui_schedule_target_unavailable');
  if (response?.data?.code === 'time_passed') return localize('com_ui_schedule_time_passed');
  if (response?.data?.code === 'start_after_end')
    return localize('com_ui_schedule_start_after_end');
  if (response?.data?.code === 'max_runs_used') return localize('com_ui_schedule_max_runs_used');
  if (response?.data?.code === 'workspace_enable_required')
    return localize('com_ui_schedule_workspace_enable_required');
  return response?.data?.code === 'mcp_unavailable'
    ? localize(MCP_STATUS_LABELS.mcp_unavailable)
    : undefined;
}

/** The server turned down the authorization sent with a create, by one of its `consent_` codes. */
export function scheduleAuthorizationRejected(error: Error): boolean {
  const code = (error as Error & { response?: { data?: { code?: unknown } } }).response?.data?.code;
  return typeof code === 'string' && code.startsWith('consent_');
}

/** Preserves the structured recovery projection for immediate create, update, and
 * Run Now failures. The message formatter and every recovery surface consume the
 * same parsed outcome rather than independently interpreting the response. */
export function scheduleMCPErrorOutcomes(error: Error): ScheduleMCPOutcome[] {
  const payload = (error as Error & { response?: { data?: { mcp?: object } } }).response?.data?.mcp;
  const parsed = scheduleMCPOutcomeSchema.array().safeParse(payload);
  return parsed.success ? parsed.data : [];
}

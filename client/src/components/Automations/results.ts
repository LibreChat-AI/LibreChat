import type { RunPassedReason, ScheduleRunStatus } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';

/** The words a run's result is called by, the same for schedules and events. */
export const resultWords = {
  progress: 'com_ui_trace_status_running',
  ran: 'com_ui_events_activity_run_success',
  waiting: 'com_ui_automations_result_waiting',
  failed: 'com_ui_automations_result_failed',
  stopped: 'com_ui_automations_result_stopped',
  skipped: 'com_ui_automations_result_skipped',
  missed: 'com_ui_automations_result_missed',
  withoutTools: 'com_ui_automations_result_without_tools',
} as const satisfies Record<string, TranslationKeys>;

/** Why a run was missed or passed over. */
export const passedReasonLabels: Record<RunPassedReason, TranslationKeys> = {
  no_capacity: 'com_ui_automations_missed_no_capacity',
  not_started: 'com_ui_automations_missed_not_started',
  previous_waiting: 'com_ui_automations_skipped_previous_waiting',
  no_access: 'com_ui_automations_refused_no_access',
};

/** Why a run was skipped, by the status that says it. */
const skippedReasonLabels: Partial<Record<ScheduleRunStatus, TranslationKeys>> = {
  skipped_overlap: 'com_ui_automations_skipped_overlap',
  skipped_balance: 'com_ui_automations_skipped_balance',
  skipped_cap: 'com_ui_automations_skipped_cap',
  skipped_mcp: 'com_ui_automations_skipped_mcp',
};

/** Why a run did not take place, for the line below its result. */
export const passedReason = ({
  status,
  reason,
}: {
  status: ScheduleRunStatus;
  reason?: RunPassedReason;
}): TranslationKeys | undefined =>
  reason != null ? passedReasonLabels[reason] : skippedReasonLabels[status];

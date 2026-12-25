import type { RunMissedReason, ScheduleRunStatus } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';

/** The words a run's result is called by, the same for schedules and events. */
export const resultWords = {
  progress: 'com_ui_trace_status_running',
  ran: 'com_ui_events_activity_run_success',
  failed: 'com_ui_automations_result_failed',
  skipped: 'com_ui_automations_result_skipped',
  missed: 'com_ui_automations_result_missed',
  withoutTools: 'com_ui_automations_result_without_tools',
} as const satisfies Record<string, TranslationKeys>;

/** Why a run was missed. */
export const missedReasonLabels: Record<RunMissedReason, TranslationKeys> = {
  no_capacity: 'com_ui_automations_missed_no_capacity',
  not_started: 'com_ui_automations_missed_not_started',
};

/** Why a run was skipped, by the status that says it. */
const skippedReasonLabels: Partial<Record<ScheduleRunStatus, TranslationKeys>> = {
  skipped_overlap: 'com_ui_automations_skipped_overlap',
  skipped_balance: 'com_ui_automations_skipped_balance',
  skipped_cap: 'com_ui_automations_skipped_cap',
};

/** Why a run did not take place, for the line below its result. */
export const passedReason = ({
  status,
  reason,
}: {
  status: ScheduleRunStatus;
  reason?: RunMissedReason;
}): TranslationKeys | undefined =>
  reason != null ? missedReasonLabels[reason] : skippedReasonLabels[status];

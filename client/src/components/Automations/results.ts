import type { RunMissedReason } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';

/** The words a run's result is called by, the same for schedules and events. */
export const resultWords = {
  missed: 'com_ui_automations_result_missed',
  withoutTools: 'com_ui_automations_result_without_tools',
} as const satisfies Record<string, TranslationKeys>;

/** Why a run was missed. */
export const missedReasonLabels: Record<RunMissedReason, TranslationKeys> = {
  no_capacity: 'com_ui_automations_missed_no_capacity',
  not_started: 'com_ui_automations_missed_not_started',
};

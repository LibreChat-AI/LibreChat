import { lateMs } from 'librechat-data-provider';
import type { TSchedule, ScheduleRunStatus } from 'librechat-data-provider';
import type { LocalizeFunction } from '~/common';
import type { TranslationKeys } from '~/hooks';
import { resultWords } from '~/components/Automations/results';

/**
 * What a schedule row is doing, as one value.
 *
 * The marker in the margin and the word at the end of the title line are two faces
 * of this, so deriving it once is what keeps a green dot from sitting beside the
 * word "failed". `running` is the only state with nothing to say: its row shows when
 * the next run lands instead.
 */
export type ScheduleRowTone = 'running' | 'paused' | 'finished' | 'warning' | 'error';

export interface ScheduleRowState {
  tone: ScheduleRowTone;
  /** Null while the clock is in charge, which is when the next run speaks instead. A run a
   *  person stopped is named, and calls for nothing. */
  label: string | null;
  /** Set when the label names the result itself, so a list says it in place of "Attention". */
  result?: boolean;
}

/** How a finished run colours the row that owns it. */
const RUN_TONE: Record<ScheduleRunStatus, { tone: ScheduleRowTone; label: TranslationKeys }> = {
  success: { tone: 'running', label: 'com_ui_schedule_last_run' },
  error: { tone: 'error', label: 'com_ui_schedule_last_run_failed' },
  interrupted: { tone: 'error', label: 'com_ui_schedule_last_run_failed' },
  requires_action: { tone: 'warning', label: 'com_ui_schedule_needs_approval' },
  started: { tone: 'running', label: 'com_ui_schedule_run_started' },
  skipped_overlap: { tone: 'running', label: resultWords.skipped },
  skipped_balance: { tone: 'warning', label: resultWords.skipped },
  skipped_mcp: { tone: 'warning', label: resultWords.skipped },
  // A subscription's statuses; a schedule's run never ends in either.
  skipped_cap: { tone: 'running', label: resultWords.skipped },
  refused: { tone: 'warning', label: resultWords.skipped },
  missed: { tone: 'warning', label: resultWords.missed },
};

/**
 * Read in the order the owner would ask: has something stopped it, is it paused,
 * did the last run end badly, and otherwise it is simply running.
 *
 * One that has no run left is finished, not paused, and says so unless its last run failed
 * or, for a one-time schedule, never happened.
 *
 * A schedule the system disabled reads as paused with an error marker, because the
 * clock has stopped either way and the reason is printed underneath.
 */
export function scheduleRowState(
  schedule: Pick<TSchedule, 'enabled' | 'disabledReason' | 'lastRun' | 'finishedAt'>,
  localize: LocalizeFunction,
): ScheduleRowState {
  if (schedule.disabledReason === 'missed') {
    return { tone: 'error', label: localize(resultWords.missed) };
  }
  if (schedule.disabledReason != null) {
    return { tone: 'error', label: localize('com_ui_schedule_paused') };
  }
  if (!schedule.enabled && schedule.finishedAt == null) {
    return { tone: 'paused', label: localize('com_ui_schedule_paused') };
  }
  if (schedule.lastRun?.stopped) {
    return {
      tone: schedule.finishedAt != null ? 'finished' : 'running',
      label: localize(resultWords.stopped),
    };
  }
  /** A run its owner skipped names no server, and asks nothing more of them. */
  const chosen = schedule.lastRun?.status === 'skipped_mcp' && !schedule.lastRun.mcp?.length;
  const lastRun = schedule.lastRun && !chosen ? RUN_TONE[schedule.lastRun.status] : null;
  if (lastRun != null && lastRun.tone !== 'running') {
    return {
      tone: lastRun.tone,
      label: localize(lastRun.label),
      ...(lastRun.tone === 'warning' &&
        schedule.lastRun?.status !== 'requires_action' && { result: true }),
    };
  }
  if (schedule.finishedAt != null) {
    const { scheduledFor, firedAt } = schedule.lastRun ?? {};
    const isLate = scheduledFor != null && firedAt != null && lateMs(scheduledFor, firedAt) > 0;
    return {
      tone: 'finished',
      label: localize(isLate ? 'com_ui_schedule_finished_late' : 'com_ui_schedule_finished'),
    };
  }
  return { tone: 'running', label: null };
}

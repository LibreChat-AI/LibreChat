import { useCallback, useState } from 'react';
import { useToastContext } from '@librechat/client';
import type { ScheduleWaitAction, TSchedule } from 'librechat-data-provider';
import type { ImmediateScheduleMCPFailure } from './errors';
import type { TranslationKeys } from '~/hooks';
import {
  scheduleMCPErrorMessage,
  scheduleMCPErrorOutcomes,
  scheduleLastRunKey,
  scheduleMCPCardOutcomes,
  scheduleDisabledMCPLabel,
  scheduleRunErrorMessage,
  DISABLED_REASON_LABELS,
} from './errors';
import {
  useUpdateScheduleMutation,
  useRunScheduleNowMutation,
  useDecideScheduleWaitMutation,
} from '~/data-provider';
import { useLiveAnnouncer } from '~/Providers';
import { useLocalize } from '~/hooks';

/** What can be done to a stored schedule without opening its editor: switch it on or off
 *  and run it now. Shared by the sidebar card and the page, so both meet the same failures
 *  and show the same MCP recovery. */
export default function useScheduleActions(
  schedule: TSchedule,
  /** Called with the stored schedule after a switch, for a surface holding its revision. */
  onUpdated?: (schedule: TSchedule) => void,
) {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const { announcePolite, announceAssertive } = useLiveAnnouncer();
  const lastRunKey = scheduleLastRunKey(schedule);
  const [immediateMCPFailure, setImmediateMCPFailure] =
    useState<ImmediateScheduleMCPFailure | null>(null);
  const [toggleError, setToggleError] = useState<string | null>(null);
  const outcomes = scheduleMCPCardOutcomes(schedule, immediateMCPFailure);
  const disabledMCPLabel = scheduleDisabledMCPLabel(schedule.disabledReason, outcomes);
  const disabledLabel: TranslationKeys | null =
    schedule.disabledReason == null
      ? null
      : (disabledMCPLabel ?? DISABLED_REASON_LABELS[schedule.disabledReason]);

  const update = useUpdateScheduleMutation({
    onSuccess: (updated, variables) => {
      setToggleError(null);
      announcePolite({
        message: localize(
          variables.payload.enabled === true
            ? 'com_ui_automations_turned_on'
            : 'com_ui_automations_turned_off',
          { 0: updated.name },
        ),
      });
      onUpdated?.(updated);
    },
    /** Re-enabling re-validates the schedule's EFFECTIVE state, so this switch is a real
     *  place to meet a 400. A generic failure toast would leave the owner flipping a
     *  switch that keeps flipping back; point them at the editor instead. */
    onError: (error, variables) => {
      const failures = scheduleMCPErrorOutcomes(error);
      setImmediateMCPFailure(failures.length > 0 ? { outcomes: failures, lastRunKey } : null);
      const status = (error as { response?: { status?: number } } | undefined)?.response?.status;
      const blockedEnable = status === 400 && variables.payload.enabled === true;
      const message =
        scheduleMCPErrorMessage(error, localize) ??
        localize(blockedEnable ? 'com_ui_schedule_enable_blocked' : 'com_ui_error');
      setToggleError(message);
      announceAssertive({ message });
      showToast({ message, status: 'error' });
    },
  });
  const run = useRunScheduleNowMutation();
  const wait = useDecideScheduleWaitMutation();

  const toggle = useCallback(
    (checked: boolean) => {
      setImmediateMCPFailure(null);
      setToggleError(null);
      update.mutate({ id: schedule.id, payload: { enabled: checked } });
    },
    [schedule.id, update],
  );

  const runNow = useCallback(
    (onStarted?: () => void) => {
      setImmediateMCPFailure(null);
      run.mutate(schedule.id, {
        onSuccess: () => {
          showToast({ message: localize('com_ui_schedule_run_now_started'), status: 'success' });
          onStarted?.();
        },
        onError: (error) => {
          const failures = scheduleMCPErrorOutcomes(error);
          setImmediateMCPFailure(failures.length > 0 ? { outcomes: failures, lastRunKey } : null);
          showToast({ message: scheduleRunErrorMessage(error, localize), status: 'error' });
        },
      });
    },
    [schedule.id, run, showToast, localize, lastRunKey],
  );

  /** Has the due run go on without the servers it waits for, or not run at all. */
  const decide = useCallback(
    (action: ScheduleWaitAction) => {
      if (schedule.nextRunAt == null) return;
      wait.mutate(
        { id: schedule.id, action, scheduledFor: schedule.nextRunAt },
        {
          onError: (error) => {
            const { status } =
              (error as { response?: { status?: number } } | undefined)?.response ?? {};
            showToast({
              message: localize(status === 409 ? 'com_ui_schedule_wait_over' : 'com_ui_error'),
              status: 'error',
            });
          },
        },
      );
    },
    [schedule.id, schedule.nextRunAt, wait, showToast, localize],
  );

  return {
    outcomes,
    disabledLabel,
    toggle,
    toggling: update.isLoading,
    toggleError,
    clearToggleError: () => setToggleError(null),
    runNow,
    running: run.isLoading,
    decide,
    deciding: wait.isLoading,
  };
}

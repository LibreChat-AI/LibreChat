/* Scheduled chats */
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { QueryKeys, MutationKeys, dataService } from 'librechat-data-provider';
import type {
  TSchedule,
  TCreateSchedule,
  TUpdateSchedule,
  TDecideScheduleWait,
  TSchedulesResponse,
  TScheduleRunNowResponse,
} from 'librechat-data-provider';
import type { QueryClient, UseMutationOptions } from '@tanstack/react-query';
import { trackScheduledRun } from './admission';
import { announceScheduleChange } from './tabs';

/** The chat a schedule continues, as the list has it: before the change that was just made. */
const listedTarget = (queryClient: QueryClient, id: string): string | undefined =>
  queryClient
    .getQueryData<TSchedulesResponse>([QueryKeys.schedules])
    ?.schedules.find((schedule) => schedule.id === id)?.targetConversationId;

export const useCreateScheduleMutation = (
  options?: UseMutationOptions<TSchedule, Error, TCreateSchedule>,
) => {
  const queryClient = useQueryClient();
  return useMutation<TSchedule, Error, TCreateSchedule>(
    [MutationKeys.createSchedule],
    (payload: TCreateSchedule) => dataService.createSchedule(payload),
    {
      ...options,
      onSuccess: (...args) => {
        announceScheduleChange(queryClient, [args[0].targetConversationId]);
        queryClient.invalidateQueries([QueryKeys.schedules]);
        options?.onSuccess?.(...args);
      },
    },
  );
};

export type UpdateScheduleParams = { id: string; payload: TUpdateSchedule };
export const useUpdateScheduleMutation = (
  options?: UseMutationOptions<TSchedule, Error, UpdateScheduleParams>,
) => {
  const queryClient = useQueryClient();
  return useMutation<TSchedule, Error, UpdateScheduleParams>(
    [MutationKeys.updateSchedule],
    ({ id, payload }: UpdateScheduleParams) => dataService.updateSchedule(id, payload),
    {
      ...options,
      onSuccess: (...args) => {
        announceScheduleChange(queryClient, [
          args[0].targetConversationId,
          listedTarget(queryClient, args[1].id),
        ]);
        queryClient.invalidateQueries([QueryKeys.schedules]);
        // An edit ends the grant the schedule had, or replaces it: what it may use changed.
        queryClient.invalidateQueries([QueryKeys.scheduleMCPConsent, args[1].id]);
        options?.onSuccess?.(...args);
      },
    },
  );
};

export const useDeleteScheduleMutation = (
  options?: UseMutationOptions<{ id: string }, Error, string>,
) => {
  const queryClient = useQueryClient();
  return useMutation<{ id: string }, Error, string>(
    [MutationKeys.deleteSchedule],
    (id: string) => dataService.deleteSchedule(id),
    {
      ...options,
      // An `unconfirmed` 503 is still a server-side mutation: the schedule has
      // already been disabled, marked deleting, and hidden from list reads.
      // Refresh on either outcome so the card cannot remain actionable in cache.
      onSettled: (...args) => {
        announceScheduleChange(queryClient, [listedTarget(queryClient, args[2])]);
        queryClient.invalidateQueries([QueryKeys.schedules]);
        queryClient.invalidateQueries([QueryKeys.scheduleRuns]);
        options?.onSettled?.(...args);
      },
    },
  );
};

export const useDecideScheduleWaitMutation = () => {
  const queryClient = useQueryClient();
  return useMutation<TSchedule, Error, TDecideScheduleWait & { id: string }>(
    [MutationKeys.decideScheduleWait],
    ({ id, ...payload }) => dataService.decideScheduleWait(id, payload),
    {
      // A refusal says the run stopped waiting, so the list is behind then too.
      onSettled: () => {
        queryClient.invalidateQueries([QueryKeys.schedules]);
        queryClient.invalidateQueries([QueryKeys.scheduleRuns]);
      },
    },
  );
};

export const useRunScheduleNowMutation = (
  options?: UseMutationOptions<TScheduleRunNowResponse, Error, string>,
) => {
  const queryClient = useQueryClient();
  return useMutation<TScheduleRunNowResponse, Error, string>(
    [MutationKeys.runSchedule],
    (id: string) => dataService.runScheduleNow(id),
    {
      ...options,
      onSuccess: (data, ...rest) => {
        void trackScheduledRun(queryClient, data.conversationId);
        options?.onSuccess?.(data, ...rest);
      },
      // Invalidate on SETTLED, not just success: several run-now 409 paths are still
      // server-side mutations (a balance skip updates lastRun/counters and can
      // auto-disable; agent/permission/invalid-schedule skips disable the schedule
      // before returning), so the card must refresh on those errors too rather than
      // wait for the polling interval.
      onSettled: (...args) => {
        announceScheduleChange(queryClient, [
          args[0]?.conversationId,
          listedTarget(queryClient, args[2]),
        ]);
        queryClient.invalidateQueries([QueryKeys.schedules]);
        queryClient.invalidateQueries([QueryKeys.scheduleRuns]);
        options?.onSettled?.(...args);
      },
    },
  );
};

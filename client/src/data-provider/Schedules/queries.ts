/* Scheduled chats */
import { QueryKeys, dataService } from 'librechat-data-provider';
import { useQuery, useInfiniteQuery } from '@tanstack/react-query';
import type {
  UseQueryOptions,
  QueryObserverResult,
  UseInfiniteQueryResult,
} from '@tanstack/react-query';
import type { TSchedulesResponse, TScheduleRunHistory } from 'librechat-data-provider';

export const useSchedulesQuery = (
  config?: UseQueryOptions<TSchedulesResponse>,
): QueryObserverResult<TSchedulesResponse> => {
  return useQuery<TSchedulesResponse>([QueryKeys.schedules], () => dataService.getSchedules(), {
    // Automatic runs mutate nextRunAt/lastRun/auto-disable server-side while the
    // panel is open; refresh on focus and on a modest interval so it stays current.
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
    // A waiting run changes within seconds, and at once when its owner has just decided it.
    refetchInterval: (data) => {
      const waits = data?.schedules.flatMap(({ mcpWait }) => (mcpWait ? [mcpWait] : [])) ?? [];
      if (waits.length === 0) return 60_000;
      return waits.some(({ decision }) => decision != null) ? 3_000 : 10_000;
    },
    ...config,
  });
};

/** The caller's runs across their schedules, newest first, a page at a time. */
export const useScheduleRunHistory = (
  enabled = true,
): UseInfiniteQueryResult<TScheduleRunHistory> =>
  useInfiniteQuery<TScheduleRunHistory>(
    [QueryKeys.scheduleRuns],
    ({ pageParam }) =>
      dataService.getScheduleRunHistory(typeof pageParam === 'string' ? { before: pageParam } : {}),
    {
      enabled,
      getNextPageParam: (page) => page.next,
      refetchOnWindowFocus: true,
      refetchInterval: 60_000,
    },
  );

import { useCallback } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { QueryKeys, dataService } from 'librechat-data-provider';
import type { TScheduledOboTarget, TScheduledOboTargetsResponse } from 'librechat-data-provider';

/** The OBO servers this schedule uses that its owner may authorize for offline renewal. */
export function useScheduledObo(id: string) {
  return useQuery<TScheduledOboTargetsResponse>(
    [QueryKeys.scheduleObo, id],
    () => dataService.getScheduleObo(id),
    {
      enabled: id !== '',
      retry: false,
      refetchOnWindowFocus: false,
    },
  );
}

export function useScheduledOboMutations(id: string) {
  const queryClient = useQueryClient();
  const refresh = useCallback(() => {
    void queryClient.invalidateQueries([QueryKeys.scheduleObo, id]);
    void queryClient.invalidateQueries([QueryKeys.schedules]);
  }, [queryClient, id]);
  const authorize = useMutation(
    (target: TScheduledOboTarget) =>
      dataService.authorizeScheduleObo(id, target.server, {
        expectedScopes: target.scopes,
        expectedBinding: target.binding,
      }),
    { onSettled: refresh },
  );
  const revoke = useMutation((server: string) => dataService.revokeScheduleObo(id, server), {
    onSettled: refresh,
  });
  return { authorize, revoke };
}

import { useCallback } from 'react';
import { Alert, Button, StopGeneratingIcon } from '@librechat/client';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { dataService, MutationKeys, QueryKeys } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import useDeadline from '~/components/Responses/useDeadline';
import { FixedPauseError, fixedPauseStatus } from './stream';
import { useLocalize } from '~/hooks';

export default function Halt({
  run,
  conversationId,
  principal,
  children,
}: {
  run: string;
  conversationId: string;
  principal: string;
  children: (state: { refresh: () => void; running: boolean }) => ReactNode;
}) {
  const localize = useLocalize();
  const client = useQueryClient();
  const query = useQuery({
    queryKey: [QueryKeys.fixedScheduleStop, principal, conversationId, run],
    queryFn: async ({ signal }) => {
      const target = await dataService.getFixedScheduleStop(run, signal).catch((error) => {
        throw new FixedPauseError(fixedPauseStatus(error));
      });
      if (target.conversationId !== conversationId) throw new FixedPauseError(404);
      return target;
    },
    cacheTime: 0,
    networkMode: 'always',
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
  });
  const mutation = useMutation({
    mutationKey: [MutationKeys.stopFixedSchedule],
    networkMode: 'always',
    cacheTime: 0,
    retry: false,
    mutationFn: (reference: string) =>
      dataService.stopFixedSchedule(run, conversationId, reference),
    onSuccess: () => {
      void client.invalidateQueries([QueryKeys.messages, conversationId]);
      void client.invalidateQueries([QueryKeys.conversation, conversationId]);
    },
    onSettled: () => {
      void client.invalidateQueries([QueryKeys.scheduleRuns]);
      void client.invalidateQueries([QueryKeys.schedules]);
    },
  });
  const target = query.isError ? undefined : query.data;
  const expired = useDeadline(target?.expiresAt);
  const { refetch } = query;
  const refresh = useCallback(() => void refetch(), [refetch]);
  if (mutation.isSuccess) return <p role="status">{localize('com_ui_fixed_run_stop_done')}</p>;
  // Keep the attached transcript mounted when a refetch rejects the cached target.
  const running = query.data?.paused === false;
  return (
    <>
      {target?.paused === false && <p role="status">{localize('com_ui_fixed_run_running')}</p>}
      {children({ refresh, running })}
      {target && !query.isFetching && !expired && !mutation.isError && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={mutation.isLoading}
          onClick={() => {
            if (!mutation.isLoading && target.expiresAt > Date.now())
              mutation.mutate(target.stopRef);
          }}
        >
          <StopGeneratingIcon />
          {localize('com_ui_stop')}
        </Button>
      )}
      {mutation.isError && <Alert variant="error">{localize('com_ui_fixed_run_stop_error')}</Alert>}
      {(expired ||
        mutation.isError ||
        (query.isError &&
          fixedPauseStatus(query.error) !== 403 &&
          fixedPauseStatus(query.error) !== 404)) && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => {
            mutation.reset();
            refresh();
          }}
        >
          {localize('com_ui_fixed_run_check')}
        </Button>
      )}
    </>
  );
}

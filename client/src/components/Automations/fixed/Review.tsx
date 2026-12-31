import { useEffect, useRef, useState } from 'react';
import { Provider } from 'jotai';
import { useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router-dom';
import { buildApprovalPreviews } from '@librechat/chat';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Constants,
  dataService,
  MutationKeys,
  Permissions,
  PermissionTypes,
  QueryKeys,
} from 'librechat-data-provider';
import {
  ApprovalCard,
  ApprovalProvider,
  PausedQuestion,
  ResumeSubmitContext,
  ToolApproval,
} from '@librechat/chat/components';
import {
  Alert,
  Button,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  ErrorCard,
} from '@librechat/client';
import type { ResumeSubmitTransport } from '@librechat/chat/components';
import type { TFixedSchedulePause } from 'librechat-data-provider';
import type { FixedStreamState } from './stream';
import { FixedPauseError, fixedPauseStatus, followFixedPause, followFixedRun } from './stream';
import { useAuthContext, useClockFormat, useHasAccess, useLocalize } from '~/hooks';
import { fixedSchedulesEnabled } from '~/components/SidePanel/Schedules/enabled';
import { retryAction, useQueryFailure } from '~/hooks/useLoadFailure';
import { useGetStartupConfig } from '~/data-provider/Endpoints';
import useDeadline from '~/components/Responses/useDeadline';
import { getMessageTimestamp } from '~/utils';
import { FIXED_RUN_PARAM } from './route';
import FixedStop from './Halt';

const NOTES = {
  following: 'com_ui_fixed_run_following',
  complete: 'com_ui_fixed_run_finished',
  reconcile: 'com_ui_fixed_run_reconcile',
  interrupted: 'com_ui_fixed_run_interrupted',
} as const;

function unavailable(error: unknown) {
  const status = fixedPauseStatus(error);
  return status === 401 || status === 403 || status === 404 || status === 409 || status === 410;
}

/** Only the history row ID is navigable. The pause and its credentials are always issued anew. */
export default function FixedRunReview({
  conversationId,
  pending,
}: {
  conversationId?: string;
  pending?: boolean;
}) {
  const [params, setParams] = useSearchParams();
  const run = params.get(FIXED_RUN_PARAM);
  const { data } = useGetStartupConfig({ enabled: run != null });
  const { isAuthenticated, token, user } = useAuthContext();
  const allowed = useHasAccess({
    permissionType: PermissionTypes.SCHEDULES,
    permission: Permissions.USE,
  });
  const localize = useLocalize();
  if (
    !run ||
    !conversationId ||
    conversationId === Constants.NEW_CONVO ||
    pending ||
    !allowed ||
    !isAuthenticated ||
    !token ||
    !user ||
    !fixedSchedulesEnabled(data?.interface?.schedules)
  )
    return null;

  const principal = JSON.stringify([user.id, user.tenantId]);
  const close = () =>
    setParams(
      (previous) => {
        const next = new URLSearchParams(previous);
        next.delete(FIXED_RUN_PARAM);
        return next;
      },
      { replace: true },
    );

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogContent
        showCloseButton={false}
        className="max-h-[85vh] w-11/12 max-w-lg overflow-auto"
      >
        <DialogHeader>
          <DialogTitle>{localize('com_ui_fixed_run_review')}</DialogTitle>
          <DialogDescription>{localize('com_ui_fixed_run_description')}</DialogDescription>
        </DialogHeader>
        <FixedStop
          key={JSON.stringify([principal, conversationId, run])}
          principal={principal}
          run={run}
          conversationId={conversationId}
        >
          {({ refresh, running }) => (
            <Review
              principal={principal}
              run={run}
              conversationId={conversationId}
              token={token}
              refreshStop={refresh}
              running={running}
            />
          )}
        </FixedStop>
        <DialogClose asChild>
          <Button type="button" variant="outline" size="sm">
            {localize('com_ui_close')}
          </Button>
        </DialogClose>
      </DialogContent>
    </Dialog>
  );
}

function LiveRun({
  run,
  conversationId,
  token,
  refresh,
  refreshStop,
}: {
  run: string;
  conversationId: string;
  token: string;
  refresh: () => void;
  refreshStop: () => void;
}) {
  const localize = useLocalize();
  const [attempt, setAttempt] = useState(0);
  const [output, setOutput] = useState('');
  const [state, setState] = useState<FixedStreamState>();
  const client = useQueryClient();
  useEffect(() => {
    const controller = new AbortController();
    followFixedRun({ run, conversationId, token, controller, onText: setOutput, onEnd: setState });
    return () => controller.abort();
  }, [run, conversationId, token, attempt]);
  useEffect(() => {
    if (state !== 'complete' && state !== 'reconcile') return;
    refreshStop();
    void client.invalidateQueries([QueryKeys.scheduleRuns]);
    void client.invalidateQueries([QueryKeys.messages, conversationId]);
  }, [client, conversationId, refreshStop, state]);
  return (
    <div className="min-w-0 space-y-3">
      <p role="status">{localize(state ? NOTES[state] : 'com_ui_fixed_run_following')}</p>
      {output && (
        <p dir="auto" className="break-words whitespace-pre-wrap">
          {output}
        </p>
      )}
      {(state === 'interrupted' || state === 'reconcile') && (
        <Button
          variant="outline"
          size="sm"
          onClick={() => {
            refresh();
            setState(undefined);
            setAttempt((value) => value + 1);
          }}
        >
          {localize('com_ui_fixed_run_reconnect')}
        </Button>
      )}
    </div>
  );
}

function Review({
  run,
  principal,
  conversationId,
  token,
  refreshStop,
  running,
}: {
  run: string;
  principal: string;
  conversationId: string;
  token: string;
  refreshStop: () => void;
  running: boolean;
}) {
  const localize = useLocalize();
  const query = useQuery({
    queryKey: [QueryKeys.fixedSchedulePause, principal, conversationId, run],
    queryFn: async ({ signal }) => {
      const pause = await dataService.getFixedSchedulePause(run, signal).catch((error) => {
        if (signal?.aborted) throw error;
        throw new FixedPauseError(fixedPauseStatus(error));
      });
      if (pause.conversationId !== conversationId) throw new FixedPauseError(404);
      return pause;
    },
    cacheTime: 0,
    networkMode: 'always',
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
  });
  const failure = useQueryFailure(
    {
      ...query,
      refetch: (options) => {
        refreshStop();
        return query.refetch(options);
      },
    },
    `${principal}:${conversationId}:${run}`,
  );
  // A refetch can report a consumed pause while retaining its last successful payload.
  if (running && (!query.data || fixedPauseStatus(query.error) === 404))
    return (
      <LiveRun
        run={run}
        conversationId={conversationId}
        token={token}
        refreshStop={refreshStop}
        refresh={() => {
          refreshStop();
          void query.refetch();
        }}
      />
    );
  if (query.isFetching && !failure)
    return <p role="status">{localize('com_ui_fixed_run_loading')}</p>;
  if (failure || !query.data) {
    const error = failure?.error ?? query.error;
    const terminal = unavailable(error);
    return (
      <ErrorCard
        message={localize(terminal ? 'com_ui_fixed_run_unavailable' : 'com_ui_fixed_run_error')}
        manualRetryFailed={!terminal && failure?.manualRetryFailed === true}
        action={terminal ? undefined : retryAction(failure, localize('com_ui_retry'))}
      />
    );
  }
  return (
    <Decision
      key={query.dataUpdatedAt}
      pause={query.data}
      token={token}
      refreshStop={refreshStop}
      refresh={() => {
        refreshStop();
        void query.refetch();
      }}
    />
  );
}

function Decision({
  pause,
  token,
  refreshStop,
  refresh,
}: {
  pause: TFixedSchedulePause;
  token: string;
  refresh: () => void;
  refreshStop: () => void;
}) {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const hour12 = useClockFormat();
  const client = useQueryClient();
  const expired = useDeadline(pause.expiresAt);
  const stream = useRef<AbortController>();
  const mounted = useRef(false);
  const [output, setOutput] = useState('');
  const [state, setState] = useState<FixedStreamState | 'following'>();
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      stream.current?.abort();
    };
  }, []);
  const mutation = useMutation({
    mutationKey: [MutationKeys.resumeFixedSchedule],
    cacheTime: 0,
    networkMode: 'always',
    retry: false,
    mutationFn: async ({
      actionId,
      resolution,
    }: {
      actionId: string;
      resolution: Parameters<typeof followFixedPause>[0]['resolution'];
    }) => {
      if (!mounted.current || actionId !== pause.actionId || pause.expiresAt <= Date.now())
        throw new FixedPauseError(409);
      stream.current?.abort();
      const controller = new AbortController();
      stream.current = controller;
      await followFixedPause({
        pause,
        resolution,
        token,
        controller,
        onText: setOutput,
        onEnd: (next) => {
          setState(next);
          refreshStop();
          void client.invalidateQueries([QueryKeys.messages, pause.conversationId]);
          void client.invalidateQueries([QueryKeys.conversation, pause.conversationId]);
          void client.invalidateQueries([QueryKeys.scheduleRuns]);
          void client.invalidateQueries([QueryKeys.schedules]);
        },
      });
      if (!controller.signal.aborted) setState((current) => current ?? 'following');
      if (mounted.current) refreshStop();
      // The FINAL frame can precede the durable occurrence write. Leave the next
      // Activity mount stale even if the stream is closed before FINAL arrives.
      void client.invalidateQueries({ queryKey: [QueryKeys.scheduleRuns], refetchType: 'none' });
    },
  });
  const transport: ResumeSubmitTransport = {
    submitToolApproval: (actionId, resolution) => mutation.mutateAsync({ actionId, resolution }),
    submitAskAnswer: (actionId, resolution) => mutation.mutateAsync({ actionId, resolution }),
  };
  const at = getMessageTimestamp(pause.scheduledFor, i18n.language, hour12);
  const note = state ? NOTES[state] : undefined;
  const denied = unavailable(mutation.error) || (expired && !mutation.isLoading && state == null);

  return (
    <div className="min-w-0 space-y-3">
      {at && (
        <p className="text-text-secondary text-sm">
          {localize('com_ui_fixed_run_scheduled', { 0: at.absolute, 1: at.iso })}
        </p>
      )}
      {state == null && !denied && (
        <Provider>
          <ApprovalProvider pendingAction={pause}>
            <ResumeSubmitContext.Provider value={transport}>
              <Controls pause={pause} />
            </ResumeSubmitContext.Provider>
          </ApprovalProvider>
        </Provider>
      )}
      {denied && <Alert variant="error">{localize('com_ui_fixed_run_unavailable')}</Alert>}
      {note && <p role="status">{localize(note)}</p>}
      {state == null && mutation.isLoading && (
        <p role="status">{localize('com_ui_fixed_run_connecting')}</p>
      )}
      {state != null && output && (
        <p dir="auto" className="break-words whitespace-pre-wrap">
          {output}
        </p>
      )}
      {(denied || state === 'reconcile' || state === 'interrupted') && (
        <Button variant="outline" size="sm" onClick={refresh}>
          {localize('com_ui_fixed_run_check')}
        </Button>
      )}
    </div>
  );
}

function Controls({ pause }: { pause: TFixedSchedulePause }) {
  const localize = useLocalize();
  const { actionId, payload } = pause;
  if (payload.type === 'ask_user_question') {
    return (
      <PausedQuestion
        actionId={actionId}
        question={payload.question}
        questions={payload.questions}
      />
    );
  }
  if (payload.type === 'tool_input') {
    return <Alert variant="error">{localize('com_ui_approval_unavailable')}</Alert>;
  }
  const configs = new Map(payload.review_configs.map((config) => [config.tool_call_id, config]));
  const requests = payload.action_requests;
  if (!requests.length || requests.some((request) => !configs.has(request.tool_call_id))) {
    return <Alert variant="error">{localize('com_ui_approval_unavailable')}</Alert>;
  }
  const previews = buildApprovalPreviews(requests);
  const batch = requests.length > 1;
  return (
    <div className="bg-surface-secondary rounded-theme-surface-lg flex flex-col gap-2 p-2">
      {requests.map((request, index) => {
        const config = configs.get(request.tool_call_id);
        if (!config) return null;
        const preview = previews[index];
        return (
          <ApprovalCard
            key={request.tool_call_id}
            actionId={actionId}
            toolCallId={request.tool_call_id}
            toolName={request.name}
            preview={preview}
            localize={localize}
            index={batch ? index : undefined}
          >
            <ToolApproval
              framed
              toolCallId={request.tool_call_id}
              args={request.arguments}
              approval={{ ...config, actionId, description: preview.description }}
            />
          </ApprovalCard>
        );
      })}
    </div>
  );
}

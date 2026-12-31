import { useId, useState } from 'react';
import { MessageSquare } from 'lucide-react';
import { CopyButton } from '@librechat/chat/components';
import { useMutation, useQuery } from '@tanstack/react-query';
import { MutationKeys, QueryKeys, dataService } from 'librechat-data-provider';
import { Button, ErrorCard, Spinner, TooltipAnchor, labelVariants } from '@librechat/client';
import type { SlackWorkspace } from 'librechat-data-provider';
import { useAuthContext, useCopyToClipboard, useLocalize } from '~/hooks';
import { retryAction, useQueryFailure } from '~/hooks/useLoadFailure';
import Refresh, { useRefresh } from '~/components/ui/Refresh';
import { channelErrorLabel } from '~/utils/channelErrors';
import { useSlackRoutes } from '../useSlackWorkspaces';
import useNotify from '../useNotify';
import { cn } from '~/utils';

type Tone = 'success' | 'warning';

function Row({
  label,
  tone,
  state,
  action,
}: {
  label: string;
  tone: Tone;
  state: string;
  action?: React.ReactNode;
}) {
  return (
    <li className="flex min-h-8 items-center gap-3">
      <span className="text-text-primary min-w-0 flex-1 text-sm">{label}</span>
      {action}
      <span className="text-text-secondary flex items-center gap-2 text-sm">
        <span
          aria-hidden="true"
          className={cn(
            'size-2 shrink-0 rounded-full',
            tone === 'success' ? 'bg-status-success' : 'bg-status-warning',
          )}
        />
        {state}
      </span>
    </li>
  );
}

/** Copies the Events URL while no event has arrived, so the app's settings can take it. */
function CopyUrl({ url }: { url: string }) {
  const localize = useLocalize();
  const [copied, setCopied] = useState(false);
  const copy = useCopyToClipboard({ text: url });
  return (
    <CopyButton
      isCopied={copied}
      onClick={() => copy(setCopied)}
      iconOnly
      label={localize('com_ui_slack_copy_url')}
    />
  );
}

/** Whether the gateway, Slack's events and the granted scopes reach this workspace. */
export default function Status({
  workspace,
  principalKey,
  canManage,
}: {
  workspace: SlackWorkspace;
  principalKey: string;
  canManage: boolean;
}) {
  const localize = useLocalize();
  const id = useId();
  const notify = useNotify();
  const { user } = useAuthContext();
  const routes = useSlackRoutes(principalKey, workspace.workspaceId);
  const detailKey = [
    QueryKeys.slackWorkspaces,
    principalKey,
    'detail',
    workspace.workspaceId,
  ] as const;
  const detail = useQuery(detailKey, () => dataService.getSlackWorkspace(workspace.workspaceId), {
    retry: false,
    refetchOnWindowFocus: false,
  });
  const setup = useQuery(
    [QueryKeys.slackApps, principalKey, 'setup'],
    () => dataService.getSlackApps(),
    { enabled: canManage, retry: false, refetchOnWindowFocus: false, select: (page) => page.setup },
  );
  const refresh = useRefresh(detail, workspace.workspaceId);
  const detailFailure = useQueryFailure(
    detail,
    `${principalKey}:${workspace.workspaceId}`,
    detailKey,
  );
  const test = useMutation({
    mutationKey: [MutationKeys.slackWorkspaceTest, principalKey, workspace.workspaceId],
    mutationFn: () => dataService.sendSlackWorkspaceTest(workspace.workspaceId),
    onSuccess: () => notify.success('com_ui_slack_test_sent'),
    onError: (error) => {
      const key = channelErrorLabel(error, 'com_ui_slack_test_error');
      /* A direct message reaches only an agent set for the whole workspace. */
      notify.error(
        key === 'com_ui_slack_test_not_linked' && !direct
          ? 'com_ui_slack_test_not_linked_channel'
          : key,
      );
    },
  });
  const rows = routes.data?.pages.flatMap((page) => page.routes) ?? [];
  const direct = rows.some((row) => !row.externalChannelId);
  const current = detail.data?.workspace ?? workspace;
  const gatewaySeen = detail.data?.gatewaySeen;
  const receiving = Boolean(current.lastEventAt);
  const missing = Boolean(current.missingScopes?.length);
  const events =
    setup.data && user
      ? `${setup.data.eventsBaseUrl}/${encodeURIComponent(user.tenantId || '_')}/${encodeURIComponent(current.appId)}`
      : undefined;

  return (
    <section aria-labelledby={`${id}-status`} className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <h3 id={`${id}-status`} className={labelVariants({ variant: 'section' })}>
          {localize('com_ui_slack_status')}
        </h3>
        <TooltipAnchor
          description={localize('com_ui_refresh')}
          render={
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={localize('com_ui_refresh')}
              disabled={refresh.busy}
              onClick={refresh.run}
            >
              <Refresh spinning={refresh.busy} />
            </Button>
          }
        />
      </div>
      {detailFailure && (
        <ErrorCard
          message={localize('com_ui_slack_workspaces_load_error')}
          manualRetryFailed={detailFailure.manualRetryFailed}
          action={retryAction(detailFailure, localize('com_ui_retry'))}
        />
      )}
      <ul className="flex flex-col gap-1">
        {gatewaySeen !== undefined && (
          <Row
            label={localize('com_ui_slack_status_gateway')}
            tone={gatewaySeen ? 'success' : 'warning'}
            state={localize(
              gatewaySeen ? 'com_ui_slack_status_online' : 'com_ui_slack_status_offline',
            )}
          />
        )}
        <Row
          label={localize('com_ui_slack_status_events')}
          tone={receiving ? 'success' : 'warning'}
          state={localize(
            receiving ? 'com_ui_slack_status_receiving' : 'com_ui_slack_status_no_events',
          )}
          action={!receiving && events ? <CopyUrl url={events} /> : undefined}
        />
        <Row
          label={localize('com_ui_slack_status_scopes')}
          tone={missing ? 'warning' : 'success'}
          state={localize(
            missing ? 'com_ui_slack_workspaces_reinstall' : 'com_ui_slack_status_complete',
          )}
        />
      </ul>
      {/* With no agent answering anywhere, the bot sends no link and there is nothing to test. */}
      {rows.length > 0 && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="self-start"
          disabled={test.isLoading}
          aria-busy={test.isLoading}
          onClick={() => test.mutate()}
        >
          {test.isLoading ? (
            <Spinner className="size-4" aria-hidden="true" />
          ) : (
            <MessageSquare className="size-4" aria-hidden="true" />
          )}
          {localize('com_ui_slack_test_dm')}
        </Button>
      )}
    </section>
  );
}

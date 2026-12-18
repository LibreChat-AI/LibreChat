import { useId, useState } from 'react';
import { Copy, MessageSquare } from 'lucide-react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { MutationKeys, QueryKeys, dataService } from 'librechat-data-provider';
import { Alert, Button, Spinner, TooltipAnchor, labelVariants } from '@librechat/client';
import type { SlackWorkspace } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import { useAuthContext, useCopyToClipboard, useLocalize } from '~/hooks';
import Refresh, { useRefresh } from '~/components/ui/Refresh';
import { channelErrorLabel } from '~/utils/channelErrors';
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
      {action}
    </li>
  );
}

/** Copies the Events URL that Slack has not verified yet, so the app's settings can take it. */
function CopyUrl({ url }: { url: string }) {
  const localize = useLocalize();
  const [copied, setCopied] = useState(false);
  const copy = useCopyToClipboard({ text: url });
  return (
    <Button type="button" size="sm" variant="outline" onClick={() => copy(setCopied)}>
      <Copy className="size-4" aria-hidden="true" />
      {localize(copied ? 'com_ui_copied' : 'com_ui_slack_copy_url')}
    </Button>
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
  const { user } = useAuthContext();
  const detail = useQuery(
    [QueryKeys.slackWorkspaces, principalKey, 'detail', workspace.workspaceId],
    () => dataService.getSlackWorkspace(workspace.workspaceId),
    { retry: false, refetchOnWindowFocus: false },
  );
  const setup = useQuery(
    [QueryKeys.slackApps, principalKey, 'setup'],
    () => dataService.getSlackApps(),
    { enabled: canManage, retry: false, refetchOnWindowFocus: false, select: (page) => page.setup },
  );
  const refresh = useRefresh(detail, workspace.workspaceId);
  const test = useMutation({
    mutationKey: [MutationKeys.slackWorkspaceTest, principalKey, workspace.workspaceId],
    mutationFn: () => dataService.sendSlackWorkspaceTest(workspace.workspaceId),
  });
  const current = detail.data?.workspace ?? workspace;
  const gatewaySeen = detail.data?.gatewaySeen;
  const verified = Boolean(current.lastEventAt);
  const missing = Boolean(current.missingScopes?.length);
  const events =
    setup.data && user
      ? `${setup.data.eventsBaseUrl}/${encodeURIComponent(user.tenantId || '_')}/${encodeURIComponent(current.appId)}`
      : undefined;
  let testError: TranslationKeys | undefined;
  if (test.isError) testError = channelErrorLabel(test.error, 'com_ui_slack_test_error');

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
      {refresh.failed && <Alert variant="error">{localize('com_ui_slack_workspaces_error')}</Alert>}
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
          tone={verified ? 'success' : 'warning'}
          state={localize(
            verified ? 'com_ui_slack_status_verified' : 'com_ui_slack_status_unverified',
          )}
          action={!verified && events ? <CopyUrl url={events} /> : undefined}
        />
        <Row
          label={localize('com_ui_slack_status_scopes')}
          tone={missing ? 'warning' : 'success'}
          state={localize(
            missing ? 'com_ui_slack_workspaces_reinstall' : 'com_ui_slack_status_complete',
          )}
        />
      </ul>
      <div className="flex flex-col items-start gap-2 pt-1">
        <Button
          type="button"
          variant="outline"
          size="sm"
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
        {test.isSuccess && (
          <Alert variant="success" role="status">
            {localize('com_ui_slack_test_sent')}
          </Alert>
        )}
        {testError && <Alert variant="error">{localize(testError)}</Alert>}
      </div>
    </section>
  );
}

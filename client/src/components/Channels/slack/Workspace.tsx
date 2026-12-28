import { useRef, useState } from 'react';
import { isAxiosError } from 'axios';
import { Alert, Button } from '@librechat/client';
import { Pencil, RotateCw, Trash2, Unplug } from 'lucide-react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { MutationKeys, QueryKeys, dataService } from 'librechat-data-provider';
import type { SlackWorkspace } from 'librechat-data-provider';
import { useSlackRoutes, useSlackWorkspaceDetail } from '../useSlackWorkspaces';
import { channelErrorLabel } from '~/utils/channelErrors';
import useRouteAgents from './useRouteAgents';
import { ErrorCard } from '~/components/ui';
import { Body, Footer } from '../Frame';
import { useLocalize } from '~/hooks';
import useNotify from '../useNotify';
import Confirm from '../Confirm';
import Routes from './Routes';
import { cn } from '~/utils';
import Share from './Share';

/** One workspace: what is wrong with its repair, which agent answers where, and its actions. */
export default function Workspace({
  workspace,
  configured,
  canManage,
  principalKey,
  busy,
  onReconnect,
  onRetired,
  onEditApp,
  onCheck,
  onChooseAgent,
}: {
  workspace: SlackWorkspace;
  configured: boolean;
  /** A Slack administrator; a bot manager sees the checks and routing only. */
  canManage: boolean;
  principalKey: string;
  busy: boolean;
  onReconnect: () => void;
  onRetired: () => void;
  /** Opens the Slack app's credentials and connection URLs in place. */
  onEditApp: () => void;
  /** Present while Slack's address check is missing; opens that step of the setup. */
  onCheck?: () => void;
  /** Opens the agent step of the setup. */
  onChooseAgent: () => void;
}) {
  const localize = useLocalize();
  const client = useQueryClient();
  const notify = useNotify();
  /** The workspace as it was when Disconnect or Remove opened, so its revision fences the call. */
  const [confirm, setConfirm] = useState<SlackWorkspace | null>(null);
  const actionRef = useRef<HTMLButtonElement | null>(null);
  const disconnected = workspace.status === 'disconnected';
  const routes = useSlackRoutes(principalKey, workspace.workspaceId);
  const detail = useSlackWorkspaceDetail(principalKey, workspace.workspaceId);
  /* Only as the server says; an older one does not, and then nobody is offered it. */
  const shareable = configured && !disconnected && detail.data?.canShare === true;
  const { agents, shared } = useRouteAgents(principalKey, workspace.workspaceId);
  /* Only with no route at all: a workspace that answers in its channels is set up as wanted. */
  const unanswered =
    routes.data != null &&
    !routes.hasNextPage &&
    !routes.data.pages.some((page) => page.routes.length > 0);
  const retire = useMutation({
    mutationKey: [MutationKeys.slackWorkspaces, principalKey, 'retire', workspace.workspaceId],
    mutationFn: (target: SlackWorkspace) =>
      target.status === 'disconnected'
        ? dataService.removeSlackWorkspace(target.workspaceId, target.revision)
        : dataService.disconnectSlackWorkspace(target.workspaceId, target.revision),
    onSuccess: (_, target) => {
      setConfirm(null);
      notify.success(
        target.status === 'disconnected'
          ? 'com_ui_slack_workspace_removed'
          : 'com_ui_slack_workspace_disconnected',
      );
      onRetired();
    },
    /* A refused revision closes the confirmation; reopening it confirms the workspace as it is. */
    onError: (error) => {
      if (isAxiosError(error) && error.response?.status === 409) setConfirm(null);
      notify.error(channelErrorLabel(error, 'com_ui_slack_workspaces_error'));
    },
    /* The list is read again; reopening the confirmation then carries the current revision. */
    onSettled: () =>
      Promise.all([
        client.invalidateQueries([QueryKeys.slackWorkspaces, principalKey]),
        client.invalidateQueries([QueryKeys.agentChannels]),
      ]),
  });
  /* The detail is the newer read of what the installation was granted. */
  const unpermitted = Boolean((detail.data?.workspace ?? workspace).missingScopes?.length);
  /* One line for the gateway: stopped says more than old. */
  let gatewayFault: 'com_ui_slack_gateway_offline' | 'com_ui_slack_gateway_outdated' | undefined;
  if (detail.data?.gatewaySeen === false) gatewayFault = 'com_ui_slack_gateway_offline';
  else if (detail.data?.gatewayOutdated) gatewayFault = 'com_ui_slack_gateway_outdated';
  const RetireIcon = disconnected ? Trash2 : Unplug;
  const subject = confirm ?? workspace;
  const removing = subject.status === 'disconnected';
  const action = removing ? 'com_ui_slack_workspaces_remove' : 'com_ui_slack_workspaces_disconnect';
  const named = `${workspace.teamName} (${workspace.workspaceId})`;

  return (
    <>
      {!configured && (
        <Body>
          <Alert variant="info" role="status">
            {localize('com_ui_slack_off')}
          </Alert>
        </Body>
      )}
      {configured && disconnected && (
        <Body>
          <Alert variant="warning" role="status">
            {localize('com_ui_slack_disconnected_line')}
          </Alert>
        </Body>
      )}
      {configured && !disconnected && (
        <Body>
          {/* A manager has no actions below, so room is kept for the status card above. */}
          <div className={cn('flex flex-col gap-5 max-sm:gap-3', !canManage && 'min-h-44')}>
            {detail.isError && (
              <ErrorCard
                message={localize('com_ui_slack_workspaces_load_error')}
                action={{ label: localize('com_ui_retry'), onClick: () => void detail.refetch() }}
              />
            )}
            {onCheck && (
              <Alert variant="warning" role="status">
                <p>{localize('com_ui_slack_check_missing')}</p>
                <Button type="button" variant="alert-action" disabled={busy} onClick={onCheck}>
                  {localize('com_ui_slack_check_finish')}
                </Button>
              </Alert>
            )}
            {unpermitted && (
              <Alert variant="warning" role="status">
                <p>
                  {localize(
                    canManage ? 'com_ui_slack_scopes_missing' : 'com_ui_slack_scopes_missing_admin',
                  )}
                </p>
                {canManage && (
                  <Button
                    type="button"
                    variant="alert-action"
                    disabled={busy}
                    onClick={onReconnect}
                  >
                    {localize('com_ui_slack_workspaces_reconnect')}
                  </Button>
                )}
              </Alert>
            )}
            {gatewayFault && (
              <Alert variant="warning" role="status">
                {localize(gatewayFault)}
              </Alert>
            )}
            {unanswered && !canManage && !shared.isInitialLoading && !shared.isError && (
              <Alert variant="info" role="status">
                {localize(
                  agents.size > 0
                    ? 'com_ui_slack_unanswered_choose'
                    : 'com_ui_slack_unanswered_admin',
                )}
              </Alert>
            )}
            {unanswered && canManage && (
              <Alert variant="info" role="status">
                <p>{localize('com_ui_slack_agent_unset')}</p>
                <Button
                  type="button"
                  variant="alert-action"
                  disabled={busy}
                  onClick={onChooseAgent}
                >
                  {localize('com_ui_slack_agent_title')}
                </Button>
              </Alert>
            )}
            <Routes
              workspace={workspace}
              canManage={canManage}
              principalKey={principalKey}
              disabled={busy}
            />
          </div>
        </Body>
      )}
      {canManage && (
        <Footer>
          {/* Two to a row on a phone, so no label is cut; Share keeps the start of the line. */}
          <div className="grid grid-cols-2 gap-2 sm:flex sm:items-center sm:justify-end max-sm:[&>*:last-child:nth-child(odd)]:col-start-2">
            {shareable && (
              <div className="sm:me-auto">
                <Share workspace={workspace} principalKey={principalKey} disabled={busy} />
              </div>
            )}
            {configured && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-9"
                disabled={busy || retire.isLoading}
                onClick={onEditApp}
              >
                <Pencil className="size-4 shrink-0" aria-hidden="true" />
                {localize('com_ui_slack_edit_app')}
              </Button>
            )}
            {configured && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-9"
                disabled={busy || retire.isLoading}
                aria-label={localize('com_ui_slack_reconnect_named', { 0: named })}
                onClick={onReconnect}
              >
                <RotateCw className="size-4 shrink-0" aria-hidden="true" />
                {localize('com_ui_slack_workspaces_reconnect')}
              </Button>
            )}
            <Button
              ref={actionRef}
              type="button"
              variant="outline"
              size="sm"
              className="h-9"
              disabled={busy || retire.isLoading}
              aria-label={localize(
                disconnected
                  ? 'com_ui_slack_workspace_remove_named'
                  : 'com_ui_slack_disconnect_named',
                { 0: named },
              )}
              onClick={() => {
                retire.reset();
                setConfirm(workspace);
              }}
            >
              <RetireIcon className="size-4 shrink-0" aria-hidden="true" />
              {localize(disconnected ? 'com_ui_remove' : 'com_ui_disconnect')}
            </Button>
          </div>
        </Footer>
      )}
      <Confirm
        open={confirm !== null}
        title={localize(
          removing
            ? 'com_ui_slack_workspaces_remove_title'
            : 'com_ui_slack_workspaces_disconnect_title',
        )}
        subject={
          subject.appName
            ? localize('com_ui_channel_links_in', { 0: subject.appName, 1: subject.teamName })
            : subject.teamName
        }
        description={localize(
          removing ? 'com_ui_slack_workspaces_remove_confirm' : 'com_ui_slack_workspaces_confirm',
        )}
        action={localize(action)}
        loading={retire.isLoading}
        disabled={busy || confirm === null}
        onConfirm={() => {
          if (confirm) retire.mutate(confirm);
        }}
        onClose={() => setConfirm(null)}
        onRestore={() => actionRef.current?.focus()}
      />
    </>
  );
}

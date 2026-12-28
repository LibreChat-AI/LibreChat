import { useRef, useState } from 'react';
import { isAxiosError } from 'axios';
import { Alert, Button } from '@librechat/client';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { MutationKeys, QueryKeys, dataService } from 'librechat-data-provider';
import type { SlackWorkspace } from 'librechat-data-provider';
import { useSlackRoutes, useSlackWorkspaceDetail } from '../useSlackWorkspaces';
import { channelErrorLabel } from '~/utils/channelErrors';
import { Body, Footer } from '../Frame';
import { useLocalize } from '~/hooks';
import useNotify from '../useNotify';
import Confirm from '../Confirm';
import Routes from './Routes';
import Status from './Status';
import Share from './Share';

/** One workspace: its checks, then who may assign agents, then Reconnect and Disconnect. */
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
  /* Only with no route at all: a workspace that answers in its channels is set up as wanted. */
  const unanswered =
    canManage &&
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
  const removing = (confirm ?? workspace).status === 'disconnected';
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
      {configured && !disconnected && (
        <Body>
          <div className="flex flex-col gap-6">
            {onCheck && (
              <Alert variant="info" role="status">
                <p>{localize('com_ui_slack_check_missing')}</p>
                <Button type="button" variant="alert-action" disabled={busy} onClick={onCheck}>
                  {localize('com_ui_slack_check_finish')}
                </Button>
              </Alert>
            )}
            {unanswered && (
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
            <Status workspace={workspace} principalKey={principalKey} canManage={canManage} />
            <Routes workspace={workspace} principalKey={principalKey} disabled={busy} />
          </div>
        </Body>
      )}
      {canManage && (
        <Footer>
          {/* The pair stays together, so a row too narrow for three still reads as one. */}
          <div className="flex flex-wrap items-center gap-2">
            {shareable && (
              <Share workspace={workspace} principalKey={principalKey} disabled={busy} />
            )}
            {configured && (
              <Button
                type="button"
                variant="ghost"
                size="dense"
                /* The padding sits outside the label: it lines up with the column, and the three
                 * buttons keep one line on a narrow phone. */
                className="-mx-3"
                disabled={busy || retire.isLoading}
                onClick={onEditApp}
              >
                {localize('com_ui_slack_edit_app')}
              </Button>
            )}
            <div className="ms-auto flex gap-2">
              {configured && (
                <Button
                  type="button"
                  variant="outline"
                  size="dense"
                  disabled={busy || retire.isLoading}
                  aria-label={localize('com_ui_slack_reconnect_named', { 0: named })}
                  onClick={onReconnect}
                >
                  {localize('com_ui_slack_workspaces_reconnect')}
                </Button>
              )}
              <Button
                ref={actionRef}
                type="button"
                variant="outline"
                size="dense"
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
                {localize(disconnected ? 'com_ui_remove' : 'com_ui_disconnect')}
              </Button>
            </div>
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
        subject={[(confirm ?? workspace).teamName, (confirm ?? workspace).appName]
          .filter(Boolean)
          .join(' · ')}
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

import { useRef, useState } from 'react';
import { isAxiosError } from 'axios';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { MutationKeys, QueryKeys, dataService } from 'librechat-data-provider';
import {
  Button,
  Spinner,
  AlertDialog,
  AlertDialogTitle,
  AlertDialogHeader,
  AlertDialogFooter,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
} from '@librechat/client';
import type { SlackWorkspace } from 'librechat-data-provider';
import { channelErrorLabel } from '~/utils/channelErrors';
import { useLocalize } from '~/hooks';
import useNotify from '../useNotify';
import Routes from './Routes';
import Status from './Status';
import Access from './Access';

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
}) {
  const localize = useLocalize();
  const client = useQueryClient();
  const notify = useNotify();
  /** The workspace as it was when Disconnect or Remove opened, so its revision fences the call. */
  const [confirm, setConfirm] = useState<SlackWorkspace | null>(null);
  const actionRef = useRef<HTMLButtonElement | null>(null);
  const disconnected = workspace.status === 'disconnected';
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
    <div className="flex flex-col gap-6">
      {configured && !disconnected && (
        <Status workspace={workspace} principalKey={principalKey} canManage={canManage} />
      )}
      {configured && !disconnected && (
        <Routes workspace={workspace} principalKey={principalKey} disabled={busy} />
      )}
      {canManage && configured && !disconnected && (
        <Access workspace={workspace} principalKey={principalKey} disabled={busy} />
      )}
      {canManage && (
        <div className="flex flex-wrap items-center justify-end gap-2">
          {configured && (
            <Button
              type="button"
              variant="ghost"
              size="compact"
              /* The quiet ghost of the add buttons, its padding outside so the label lines up. */
              className="-ms-2.5 me-auto"
              disabled={busy || retire.isLoading}
              onClick={onEditApp}
            >
              {localize('com_ui_slack_edit_app')}
            </Button>
          )}
          {configured && (
            <Button
              type="button"
              variant="outline"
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
      )}
      <AlertDialog
        open={confirm !== null}
        onOpenChange={(next) => {
          if (!next && !retire.isLoading) setConfirm(null);
        }}
      >
        <AlertDialogContent
          className="w-11/12 max-w-md"
          onCloseAutoFocus={(event) => {
            if (actionRef.current?.isConnected) {
              event.preventDefault();
              actionRef.current.focus();
            }
          }}
        >
          <AlertDialogHeader>
            <AlertDialogTitle>{localize(action)}</AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-1 text-sm">
                <p className="text-text-primary font-medium">
                  {[(confirm ?? workspace).teamName, (confirm ?? workspace).appName]
                    .filter(Boolean)
                    .join(' · ')}
                </p>
                <p className="text-text-secondary">
                  {localize(
                    removing
                      ? 'com_ui_slack_workspaces_remove_confirm'
                      : 'com_ui_slack_workspaces_confirm',
                  )}
                </p>
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel asChild className="mt-0">
              <Button type="button" variant="outline" disabled={retire.isLoading}>
                {localize('com_ui_cancel')}
              </Button>
            </AlertDialogCancel>
            <Button
              type="button"
              variant="destructive"
              disabled={busy || retire.isLoading || confirm === null}
              aria-busy={retire.isLoading}
              onClick={() => {
                if (confirm) retire.mutate(confirm);
              }}
            >
              {retire.isLoading && <Spinner className="size-4" aria-hidden="true" />}
              {localize(action)}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

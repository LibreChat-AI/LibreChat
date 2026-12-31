import { useEffect, useState } from 'react';
import { ChevronLeft, Plus } from 'lucide-react';
import { useIsMutating } from '@tanstack/react-query';
import { MutationKeys, QueryKeys } from 'librechat-data-provider';
import {
  Chip,
  Button,
  OGDialog,
  ErrorCard,
  SlackIcon,
  OGDialogTitle,
  OGDialogHeader,
  OGDialogContent,
  labelVariants,
} from '@librechat/client';
import type { SlackWorkspace } from 'librechat-data-provider';
import type { RefObject } from 'react';
import { retryAction, useQueryFailure } from '~/hooks/useLoadFailure';
import { useSlackWorkspaces } from '../useSlackWorkspaces';
import { ScrollSentinel } from '~/components/ui';
import { useLocalize } from '~/hooks';
import AddButton from '../AddButton';
import Workspace from './Workspace';
import Loading from '../Loading';
import Hint from '../links/Hint';
import { Body } from '../Frame';
import Empty from '../Empty';
import Mark from '../Mark';
import App from './App';
import Add from './Add';

type View =
  | { kind: 'list' }
  | { kind: 'workspace'; id: string }
  | { kind: 'add' }
  /** Edit app, opened from a workspace (`id`) or from Add workspace for an app with none. */
  | { kind: 'app'; appId: string; id?: string };

/** The view the back button returns to: Edit app goes back to where it was opened. */
function previous(view: View): View {
  if (view.kind !== 'app') return { kind: 'list' };
  return view.id ? { kind: 'workspace', id: view.id } : { kind: 'add' };
}

/** The row notice: a disconnected workspace or one short of a permission needs an administrator,
 *  and without the installation config no workspace can run, so it reads as unavailable. */
export function notice(
  workspace: SlackWorkspace,
  configured: boolean,
): 'com_ui_slack_needs_attention' | 'com_ui_slack_unavailable' | undefined {
  if (workspace.status === 'disconnected') return 'com_ui_slack_needs_attention';
  if (!configured) return 'com_ui_slack_unavailable';
  if (workspace.missingScopes?.length) return 'com_ui_slack_needs_attention';
  return undefined;
}

/** A workspace with a notice cannot answer a mention, so it does not count as connected. */
export function connected(workspaces: SlackWorkspace[], configured: boolean): boolean {
  return workspaces.some((workspace) => !notice(workspace, configured));
}

/**
 * Manage Slack: one dialog whose workspace list, workspace view and Add workspace view swap in
 * place, with a back button in the header. Only a destructive confirmation opens above it.
 */
export default function Manage({
  open,
  onOpenChange,
  triggerRef,
  principalKey,
  showLink,
  busy,
  connections,
  titleRef,
  onInstall,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  triggerRef: RefObject<HTMLButtonElement | null>;
  principalKey: string;
  /** Show the line on linking an account; Integrations renders its own control. */
  showLink: boolean;
  /** A Slack connection is in progress; actions that start another wait. */
  busy: boolean;
  /** Counts finished connections; each one returns the dialog to its first page. */
  connections: number;
  /** The dialog's title, where focus goes when the control that had it has gone. */
  titleRef: RefObject<HTMLHeadingElement>;
  onInstall: (workspaceId?: string, appId?: string) => void;
}) {
  const localize = useLocalize();
  const [view, setView] = useState<View>({ kind: 'list' });
  const [seen, setSeen] = useState(connections);
  if (connections !== seen) {
    setSeen(connections);
    setView({ kind: 'list' });
  }
  const workspacesKey = [QueryKeys.slackWorkspaces, principalKey] as const;
  const status = useSlackWorkspaces(principalKey, open);
  const statusFailure = useQueryFailure(status, `${principalKey}:${open}`, workspacesKey);
  /* A view's write keeps it open until it lands, so its outcome is never unmounted unseen. */
  const saving =
    useIsMutating({ mutationKey: [MutationKeys.slackApps, principalKey] }) +
      useIsMutating({ mutationKey: [MutationKeys.slackWorkspaces, principalKey] }) +
      useIsMutating({ mutationKey: [MutationKeys.slackWorkspaceTest, principalKey] }) +
      useIsMutating({ mutationKey: [MutationKeys.slackWorkspaceRoutes, principalKey] }) >
    0;
  const locked = busy || saving;
  const first = status.data?.pages[0];
  const workspaces = status.data?.pages.flatMap((page) => page.workspaces) ?? [];
  const linkable = first != null && connected(workspaces, first.configured);
  const addable = first?.canManage === true && first.configured;
  const empty = first != null && workspaces.length === 0 && !status.hasNextPage;
  let emptyHint: 'com_ui_slack_empty_hint' | 'com_ui_slack_workspaces_admin' | undefined;
  if (first?.canManage === false) emptyHint = 'com_ui_slack_workspaces_admin';
  else if (addable) emptyHint = 'com_ui_slack_empty_hint';
  const current =
    view.kind === 'workspace' || (view.kind === 'app' && view.id)
      ? workspaces.find((workspace) => workspace.workspaceId === view.id)
      : undefined;
  /* Add workspace hides apps whose workspace is active, so it reads every workspace page first. */
  const { hasNextPage, isFetchingNextPage, fetchNextPage } = status;
  const failed = statusFailure != null;
  const discovering = view.kind === 'add' && hasNextPage === true;
  useEffect(() => {
    if (discovering && !isFetchingNextPage && !failed) void fetchNextPage({ cancelRefetch: false });
  }, [discovering, isFetchingNextPage, failed, fetchNextPage]);
  const go = (next: View) => {
    setView(next);
    // The header stays mounted across views; focus moves to the new title for screen readers.
    requestAnimationFrame(() => titleRef.current?.focus());
  };
  let title = localize('com_ui_slack_workspaces_title');
  if (view.kind === 'app') title = localize('com_ui_slack_edit_app');
  else if (current) title = current.teamName;
  else if (view.kind === 'add') title = localize('com_ui_slack_add_workspace');
  /* A workspace that is gone shows the list, which is the first page whatever opened it. */
  const listed = view.kind === 'list' || (view.kind !== 'add' && view.id != null && !current);
  const back = !listed;
  const add = () => go({ kind: 'add' });

  return (
    <OGDialog
      open={open}
      triggerRef={triggerRef}
      onOpenChange={(next) => {
        if (!next && locked) return;
        onOpenChange(next);
        if (!next) setView({ kind: 'list' });
      }}
    >
      <OGDialogContent className="w-11/12 max-w-xl grid-cols-1" showCloseButton>
        <OGDialogHeader className="me-10 min-w-0 flex-row items-center gap-3 space-y-0 text-start">
          {back && (
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="-ms-2"
              aria-label={localize('com_ui_back')}
              disabled={locked}
              onClick={() => go(previous(view))}
            >
              <ChevronLeft className="size-4" aria-hidden="true" />
            </Button>
          )}
          {!back && <Mark icon={SlackIcon} />}
          <OGDialogTitle
            ref={titleRef}
            tabIndex={-1}
            className="min-w-0 truncate [overflow-wrap:anywhere]"
          >
            {title}
          </OGDialogTitle>
        </OGDialogHeader>
        {/* A view's body scrolls between the header and, on a workspace or an app, its actions. */}
        <div className="flex max-h-[70dvh] min-h-0 flex-col gap-6">
          {view.kind === 'workspace' && current && first && (
            <Workspace
              workspace={current}
              configured={first.configured}
              canManage={first.canManage}
              principalKey={principalKey}
              busy={locked}
              onReconnect={() => onInstall(current.workspaceId)}
              onRetired={() => go({ kind: 'list' })}
              onEditApp={() => go({ kind: 'app', id: current.workspaceId, appId: current.appId })}
            />
          )}
          {view.kind === 'app' && (view.id == null || current) && (
            <App
              appId={view.appId}
              principalKey={principalKey}
              busy={locked}
              onRemoved={() => go({ kind: 'list' })}
            />
          )}
          {(view.kind === 'add' || listed) && (
            <Body>
              {discovering && !failed && <Loading />}
              {discovering && statusFailure && (
                <ErrorCard
                  message={localize('com_ui_slack_workspaces_load_error')}
                  manualRetryFailed={statusFailure.manualRetryFailed}
                  action={retryAction(statusFailure, localize('com_ui_retry'))}
                />
              )}
              {view.kind === 'add' && first && !discovering && (
                <Add
                  principalKey={principalKey}
                  busy={locked}
                  used={new Set(workspaces.map((workspace) => workspace.appId))}
                  active={
                    new Set(
                      workspaces
                        .filter((workspace) => workspace.status === 'active')
                        .map((workspace) => workspace.appId),
                    )
                  }
                  onInstall={(appId) => onInstall(undefined, appId)}
                  onEditApp={(appId) => go({ kind: 'app', appId })}
                />
              )}
              {listed && (
                <div className="flex flex-col gap-3">
                  {status.isLoading && !failed && <Loading />}
                  {statusFailure && (
                    <ErrorCard
                      message={localize('com_ui_slack_workspaces_load_error')}
                      manualRetryFailed={statusFailure.manualRetryFailed}
                      action={retryAction(statusFailure, localize('com_ui_retry'))}
                    />
                  )}
                  {first && empty && (
                    <Empty
                      icon={SlackIcon}
                      title={localize('com_ui_slack_empty')}
                      description={emptyHint && localize(emptyHint)}
                      action={
                        addable && (
                          <Button type="button" disabled={locked} onClick={add}>
                            <Plus className="size-4" aria-hidden="true" />
                            {localize('com_ui_slack_add_workspace')}
                          </Button>
                        )
                      }
                    />
                  )}
                  {first && !empty && (
                    <section className="flex flex-col gap-1">
                      <h3 className={labelVariants({ variant: 'section' })}>
                        {localize('com_ui_slack_workspaces_list')}
                      </h3>
                      <ul
                        aria-label={localize('com_ui_slack_workspaces_list')}
                        className="flex flex-col empty:hidden"
                      >
                        {workspaces.map((workspace) => {
                          /* Two apps can join one Slack team; the app name tells their rows apart. */
                          const shared = workspaces.some(
                            (other) =>
                              other.teamId === workspace.teamId &&
                              other.workspaceId !== workspace.workspaceId,
                          );
                          const app = shared ? workspace.appName || workspace.appId : undefined;
                          const manageable = first.canManage || workspace.canManageBot === true;
                          const attention = notice(workspace, first.configured);
                          return (
                            <li
                              key={workspace.workspaceId}
                              aria-label={workspace.teamName}
                              className="flex items-center gap-3 py-2"
                            >
                              <div className="min-w-0 flex-1">
                                {/* The notice sits beside the name, and under it where there is no room. */}
                                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                                  <p className="text-text-primary max-w-full truncate text-sm font-medium">
                                    {workspace.teamName}
                                  </p>
                                  {attention && <Chip tone="warning">{localize(attention)}</Chip>}
                                </div>
                                {app && (
                                  <p className="text-text-secondary truncate text-xs">{app}</p>
                                )}
                              </div>
                              {manageable && (
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="outline"
                                  className="shrink-0"
                                  disabled={locked}
                                  aria-label={localize('com_ui_slack_manage_named', {
                                    0: app ? `${workspace.teamName} · ${app}` : workspace.teamName,
                                  })}
                                  onClick={() =>
                                    go({ kind: 'workspace', id: workspace.workspaceId })
                                  }
                                >
                                  {localize('com_ui_manage')}
                                </Button>
                              )}
                            </li>
                          );
                        })}
                      </ul>
                      <ScrollSentinel
                        hasMore={status.hasNextPage === true}
                        loading={status.isFetchingNextPage}
                        disabled={failed}
                        onReach={() => void status.fetchNextPage({ cancelRefetch: false })}
                      />
                      {showLink && linkable && <Hint provider="slack" />}
                      {addable && (
                        <AddButton disabled={locked} onClick={add}>
                          <Plus className="size-4" aria-hidden="true" />
                          {localize('com_ui_slack_add_workspace')}
                        </AddButton>
                      )}
                      {!first.canManage && (
                        <p className="text-text-secondary text-xs">
                          {localize('com_ui_slack_workspaces_admin')}
                        </p>
                      )}
                    </section>
                  )}
                </div>
              )}
            </Body>
          )}
        </div>
      </OGDialogContent>
    </OGDialog>
  );
}

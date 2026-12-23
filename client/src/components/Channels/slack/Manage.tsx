import { useEffect, useRef, useState } from 'react';
import { ChevronLeft, Plus } from 'lucide-react';
import { useIsMutating } from '@tanstack/react-query';
import { MutationKeys } from 'librechat-data-provider';
import {
  Chip,
  Button,
  OGDialog,
  SlackIcon,
  OGDialogTitle,
  OGDialogHeader,
  OGDialogContent,
  labelVariants,
} from '@librechat/client';
import type { SlackWorkspace } from 'librechat-data-provider';
import type { RefObject } from 'react';
import { ScrollSentinel, ErrorCard } from '~/components/ui';
import { useSlackWorkspaces } from '../useSlackWorkspaces';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';
import Workspace from './Workspace';
import Loading from '../Loading';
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

function Mark() {
  return (
    <span
      aria-hidden="true"
      className="border-border-light bg-surface-primary text-text-primary flex size-8 shrink-0 items-center justify-center rounded-lg border [&_svg]:size-4"
    >
      <SlackIcon />
    </span>
  );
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
  onInstall: (workspaceId?: string, appId?: string) => void;
}) {
  const localize = useLocalize();
  const [view, setView] = useState<View>({ kind: 'list' });
  const titleRef = useRef<HTMLHeadingElement>(null);
  const status = useSlackWorkspaces(principalKey, open);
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
  /* A workspace with a notice cannot answer a mention, so it does not count as connected. */
  const connected =
    first != null && workspaces.some((workspace) => !notice(workspace, first.configured));
  const addable = first?.canManage === true && first.configured;
  const empty = addable && workspaces.length === 0 && !status.hasNextPage;
  const primary = !connected && !status.hasNextPage;
  const current =
    view.kind === 'workspace' || (view.kind === 'app' && view.id)
      ? workspaces.find((workspace) => workspace.workspaceId === view.id)
      : undefined;
  /* Add workspace hides apps whose workspace is active, so it reads every workspace page first. */
  const { hasNextPage, isFetchingNextPage, isError, fetchNextPage } = status;
  const discovering = view.kind === 'add' && hasNextPage === true;
  useEffect(() => {
    if (discovering && !isFetchingNextPage && !isError)
      void fetchNextPage({ cancelRefetch: false });
  }, [discovering, isFetchingNextPage, isError, fetchNextPage]);
  const go = (next: View) => {
    setView(next);
    // The header stays mounted across views; focus moves to the new title for screen readers.
    requestAnimationFrame(() => titleRef.current?.focus());
  };
  let title = localize('com_ui_slack_workspaces_title');
  if (view.kind === 'app') title = localize('com_ui_slack_edit_app');
  else if (current) title = current.teamName;
  else if (view.kind === 'add') title = localize('com_ui_slack_add_workspace');
  const back = view.kind !== 'list';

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
      <OGDialogContent className="w-11/12 max-w-xl" showCloseButton>
        <OGDialogHeader className="me-10 flex-row items-center gap-3 space-y-0 text-start">
          {back && (
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={localize('com_ui_back')}
              disabled={locked}
              onClick={() => go(previous(view))}
            >
              <ChevronLeft className="size-4" aria-hidden="true" />
            </Button>
          )}
          <Mark />
          <OGDialogTitle
            ref={titleRef}
            tabIndex={-1}
            className="min-w-0 truncate [overflow-wrap:anywhere]"
          >
            {title}
          </OGDialogTitle>
        </OGDialogHeader>
        {/* A stable gutter: a growing view (an opened manifest) never shifts the content sideways. */}
        <div className="max-h-[70dvh] scrollbar-gutter-stable overflow-y-auto">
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
          {discovering && !isError && <Loading />}
          {discovering && isError && (
            <ErrorCard
              message={localize('com_ui_slack_workspaces_error')}
              action={{
                label: localize('com_ui_retry'),
                onClick: () => void fetchNextPage({ cancelRefetch: false }),
              }}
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
          {(view.kind === 'list' || (view.kind !== 'add' && view.id != null && !current)) && (
            <div className="flex flex-col gap-3">
              {status.isLoading && <Loading />}
              {status.isError && (
                <ErrorCard
                  message={localize('com_ui_slack_workspaces_error')}
                  action={{ label: localize('com_ui_retry'), onClick: () => void status.refetch() }}
                />
              )}
              {first && (
                <section className="flex flex-col gap-1">
                  {!empty && (
                    <h3 className={labelVariants({ variant: 'section' })}>
                      {localize('com_ui_slack_workspaces_list')}
                    </h3>
                  )}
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
                          <Mark />
                          <div className="min-w-0 flex-1">
                            <p className="text-text-primary truncate text-sm font-medium">
                              {workspace.teamName}
                            </p>
                            {app && <p className="text-text-secondary truncate text-xs">{app}</p>}
                            {attention && (
                              <p className="text-text-secondary truncate text-xs sm:hidden">
                                {localize(attention)}
                              </p>
                            )}
                          </div>
                          {attention && (
                            <Chip tone="warning" className="hidden sm:inline-flex">
                              {localize(attention)}
                            </Chip>
                          )}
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
                              onClick={() => go({ kind: 'workspace', id: workspace.workspaceId })}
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
                    disabled={status.isError}
                    onReach={() => void status.fetchNextPage({ cancelRefetch: false })}
                  />
                  {showLink && connected && (
                    <p className="text-text-secondary py-1 text-sm">
                      {localize('com_ui_channel_link_hint_slack')}
                    </p>
                  )}
                  {addable && (
                    <Button
                      type="button"
                      variant={primary ? 'default' : 'ghost'}
                      size={primary ? 'default' : 'compact'}
                      className={cn(
                        empty ? 'self-center' : 'self-start',
                        primary && !empty && 'mt-2',
                      )}
                      disabled={locked}
                      onClick={() => go({ kind: 'add' })}
                    >
                      <Plus className="size-4" aria-hidden="true" />
                      {localize('com_ui_slack_add_workspace')}
                    </Button>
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
        </div>
      </OGDialogContent>
    </OGDialog>
  );
}

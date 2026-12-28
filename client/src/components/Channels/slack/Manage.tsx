import { useEffect, useState } from 'react';
import { ChevronLeft, Plus } from 'lucide-react';
import { useIsMutating } from '@tanstack/react-query';
import { MutationKeys } from 'librechat-data-provider';
import {
  Alert,
  Button,
  OGDialog,
  SlackIcon,
  OGDialogTitle,
  OGDialogHeader,
  OGDialogContent,
  labelVariants,
} from '@librechat/client';
import type { SlackWorkspace } from 'librechat-data-provider';
import type { MutableRefObject, RefObject } from 'react';
import type { SetupView, Outcome } from './setup/steps';
import { useSlackApps, useSlackWorkspaces } from '../useSlackWorkspaces';
import { checked, previousSetup, target } from './setup/steps';
import { ScrollSentinel, ErrorCard } from '~/components/ui';
import ProviderIcon from '../links/ProviderIcon';
import { useAccounts } from '../links/Manage';
import { useLocalize } from '~/hooks';
import AddButton from '../AddButton';
import Workspace from './Workspace';
import Loading from '../Loading';
import { Body } from '../Frame';
import Line from './setup/Line';
import Empty from '../Empty';
import Setup from './setup';
import Mark from '../Mark';
import Info from './Info';
import App from './App';
import Add from './Add';
import Row from './Row';

/** Every view but the list remembers where it was opened from, which is where back goes. */
type View =
  | { kind: 'list'; from?: undefined }
  /** `appId` outlives the workspace, so a new setup can go on with its app. */
  | { kind: 'workspace'; id: string; appId: string; from?: View }
  | { kind: 'add'; from?: View }
  | (SetupView & { from?: View })
  /** Edit app; `id` is the workspace it was opened from. */
  | { kind: 'app'; appId: string; id?: string; from?: View };

const LIST: View = { kind: 'list' };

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

/** Whether an agent answers a mention somewhere: in a workspace without a notice and with one. */
export function connected(workspaces: SlackWorkspace[], configured: boolean): boolean {
  return workspaces.some((workspace) => !notice(workspace, configured) && !workspace.unrouted);
}

/**
 * Manage Slack: one dialog whose workspace list, workspace view and Add workspace view swap in
 * place, with a back button in the header. Only a destructive confirmation opens above it.
 *
 * Whether a view can go on is decided here, for all of them: an app or workspace removed elsewhere,
 * a right taken away or Slack switched off replaces the view with the reason. Back and Cancel pass
 * over every view that can no longer go on.
 */
export default function Manage({
  open,
  onOpenChange,
  triggerRef,
  principalKey,
  busy,
  connections,
  outcome,
  titleRef,
  headingRef,
  onDismiss,
  onInstall,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  triggerRef: RefObject<HTMLButtonElement | null>;
  principalKey: string;
  /** A Slack connection is in progress; actions that start another wait. */
  busy: boolean;
  /** Counts finished connections; each one returns the dialog to its first page. */
  connections: number;
  /** How the last connection ended without one, said inside the setup. */
  outcome: Outcome | null;
  /** The dialog's title, where focus goes when the control that had it has gone. */
  titleRef: MutableRefObject<HTMLHeadingElement | null>;
  /** The setup step's heading, which takes focus before the title. */
  headingRef: MutableRefObject<HTMLHeadingElement | null>;
  /** The person moved on, so the last connection's outcome no longer says anything. */
  onDismiss: () => void;
  onInstall: (workspaceId?: string, appId?: string) => void;
}) {
  const localize = useLocalize();
  const [view, setView] = useState<View>(LIST);
  const [dialog, setDialog] = useState<HTMLDivElement | null>(null);
  const [seen, setSeen] = useState(connections);
  if (connections !== seen) {
    setSeen(connections);
    /* The setup goes on to its next step; anything else returns to the first page. */
    if (!(view.kind === 'setup' && view.before)) setView(LIST);
  }
  const status = useSlackWorkspaces(principalKey, open);
  /* A view's write keeps it open until it lands, so its outcome is never unmounted unseen. */
  const saving =
    useIsMutating({ mutationKey: [MutationKeys.slackApps, principalKey] }) +
      useIsMutating({ mutationKey: [MutationKeys.slackWorkspaces, principalKey] }) +
      useIsMutating({ mutationKey: [MutationKeys.slackWorkspaceTest, principalKey] }) +
      useIsMutating({ mutationKey: [MutationKeys.slackWorkspaceRoutes, principalKey] }) >
    0;

  const first = status.data?.pages[0];
  const workspaces = status.data?.pages.flatMap((page) => page.workspaces) ?? [];
  const linkable = first != null && connected(workspaces, first.configured);
  const accounts = useAccounts({
    principalKey,
    provider: 'slack',
    open,
    onOpenChange: (next) => (next ? onOpenChange(true) : close()),
    linkable,
  });
  const locked = busy || saving || accounts.busy;
  const addable = first?.canManage === true && first.configured;
  const empty = first != null && workspaces.length === 0 && !status.hasNextPage;
  let emptyHint:
    | 'com_ui_slack_off'
    | 'com_ui_slack_empty_hint'
    | 'com_ui_slack_workspaces_admin'
    | undefined;
  if (first?.canManage === false) emptyHint = 'com_ui_slack_workspaces_admin';
  else if (first?.configured === false) emptyHint = 'com_ui_slack_off';
  else if (addable) emptyHint = 'com_ui_slack_empty_hint';
  const apps = useSlackApps(principalKey, { enabled: open && addable });
  const saved = apps.data?.pages.flatMap((page) => page.apps) ?? [];
  const unused = saved.filter(
    (app) => !workspaces.some((workspace) => workspace.appId === app.appId),
  );
  /* When each list was last read before this opening; another tab may have changed it since. */
  const [since, setSince] = useState<{ apps: number; workspaces: number }>();
  if (open && !since) setSince({ apps: apps.dataUpdatedAt, workspaces: status.dataUpdatedAt });
  if (!open && since) setSince(undefined);
  const read =
    since != null && apps.dataUpdatedAt !== since.apps && status.dataUpdatedAt !== since.workspaces;
  /* With no app saved there is nothing to pick from: Add workspace is the setup's first step, and
   * without links or workspaces the dialog opens on it. Only a read of this opening can say so; until
   * then an empty cache is still loading. */
  const bare = apps.data != null && saved.length === 0 && !apps.hasNextPage;
  const none = bare && read;
  const rereading = bare && !read && (apps.isFetching || status.isFetching);
  const fresh = open && addable && empty && none && accounts.empty;
  if (view.kind === 'list' && fresh) setView({ kind: 'setup' });
  if (view.kind === 'add' && none) setView({ kind: 'setup', from: view.from });
  if (view.kind === 'setup') {
    /* The workspace Add to workspace made is the setup's from now on, so losing it is said. */
    const made = view.workspaceId ? undefined : target(view, workspaces);
    if (made) setView({ ...view, workspaceId: made.workspaceId });
    /* An attempt that ended without one leaves nothing to tell a new workspace apart from. */ else if (
      view.before &&
      outcome?.appId === view.appId
    ) {
      setView({ ...view, before: undefined });
    }
  }
  const workspaceOf = (at: View) => {
    if (at.kind === 'workspace' || at.kind === 'app') return at.id;
    if (at.kind === 'setup') return at.workspaceId ?? at.returnTo;
    return undefined;
  };
  const found = (id: string | undefined) =>
    workspaces.find((workspace) => workspace.workspaceId === id);
  /** Why a view cannot go on. A failed read is not a reason: the view offers Retry itself. */
  const why = (at: View) => {
    if (!first || at.kind === 'list') return undefined;
    const workspaceId = workspaceOf(at);
    const workspace = found(workspaceId);
    const appId = at.kind === 'setup' || at.kind === 'app' ? at.appId : undefined;
    const unread = workspace == null && status.hasNextPage === true;
    const allowed =
      first.canManage || (at.kind === 'workspace' && (workspace?.canManageBot === true || unread));
    /* A workspace view was opened by someone who managed it then. */
    if (!allowed) {
      return at.kind === 'workspace' ? 'com_ui_slack_manage_lost' : 'com_ui_slack_workspaces_admin';
    }
    /* The workspace view keeps its own actions when Slack is off, and says so itself. */
    if (!first.configured && at.kind !== 'workspace') return 'com_ui_slack_off';
    if (
      appId &&
      apps.data &&
      !apps.hasNextPage &&
      !apps.isError &&
      !saved.some((app) => app.appId === appId)
    ) {
      return 'com_ui_slack_app_gone';
    }
    if (
      workspaceId &&
      !status.hasNextPage &&
      (!workspace || (at.kind === 'setup' && workspace.status !== 'active'))
    ) {
      return 'com_ui_slack_workspace_gone';
    }
    return undefined;
  };
  const blocked = why(view);
  const current = found(workspaceOf(view));
  const app = saved.find((entry) => entry.appId === current?.appId);
  /* Slack's address check is known from the app, which only an administrator reads. */
  const reached = app ? checked(app, workspaces) : current?.lastEventAt != null || undefined;
  /** A view to lead back to: one that can go on, and does not leave for another one at once. */
  const alive = (at: View) => {
    if (at.kind === 'list') return !fresh;
    return !why(at) && !(at.kind === 'add' && none);
  };
  const nearest = (from: View | undefined): View | undefined => {
    for (let at = from; at; at = at.from) if (alive(at)) return at;
    return undefined;
  };
  /* The setup, a workspace's notices and the app lines tell which workspaces use an app, so they
   * read every page. */
  const { hasNextPage, isFetchingNextPage, isError, fetchNextPage } = status;
  const discovering = hasNextPage === true && (view.kind !== 'list' || unused.length > 0);
  useEffect(() => {
    if (discovering && !isFetchingNextPage && !isError)
      void fetchNextPage({ cancelRefetch: false });
  }, [discovering, isFetchingNextPage, isError, fetchNextPage]);
  const show = (next: View) => {
    setView(next);
    onDismiss();
    // The header stays mounted across views; focus moves to the new title for screen readers.
    requestAnimationFrame(() => titleRef.current?.focus());
  };
  const go = (next: View) => show(next.kind === 'list' ? next : { ...next, from: view });
  /** Where back goes: a step before this one, or the nearest view it was opened from. */
  const previous = (): View | undefined => {
    if (view.kind === 'list') return undefined;
    if (blocked) return nearest(view.from ?? LIST);
    if (view.kind === 'setup') {
      const app = saved.find((entry) => entry.appId === view.appId);
      const step = previousSetup(view, app, workspaces);
      if (step) return { ...step, from: view.from };
    }
    return nearest(view.from);
  };
  const back = previous();
  const close = () => {
    onOpenChange(false);
    setView(LIST);
    onDismiss();
  };
  /** A finished setup ends on its workspace, and back from there is the list. */
  const finish = (id: string) => {
    const from = view.from?.kind === 'workspace' ? view.from.from : LIST;
    show({ kind: 'workspace', id, appId: found(id)?.appId ?? '', from });
  };
  const cancel = () => {
    const to = nearest(view.from);
    if (to) show(to);
    else close();
  };
  /** The app behind what was lost is still good, so its setup goes on where it stopped. */
  const startNew = () => {
    const lost = view.kind === 'list' || view.kind === 'add' ? undefined : view.appId;
    const kept = saved.find((app) => app.appId === lost) ?? unused[0];
    show({ kind: 'setup', appId: kept?.appId, from: LIST });
  };
  let title = localize('com_ui_slack_workspaces_title');
  if (view.kind === 'app') title = localize('com_ui_slack_edit_app');
  else if (view.kind === 'workspace' && current) title = current.teamName;
  else if (view.kind === 'add') title = localize('com_ui_slack_add_workspace');
  const listed = view.kind === 'list' || !first;
  const add = () => go(none ? { kind: 'setup' } : { kind: 'add' });
  const setUp = (appId?: string) => go({ kind: 'setup', appId });
  const unfinished = addable && !status.hasNextPage ? unused : [];
  const addButton = addable && (
    <AddButton disabled={locked} onClick={add}>
      <Plus className="size-4" aria-hidden="true" />
      {localize('com_ui_slack_add_workspace')}
    </AddButton>
  );
  const lines = unfinished.length > 0 && (
    <section className="flex flex-col gap-3">
      <h3 className={labelVariants({ variant: 'section' })}>
        {localize('com_ui_slack_apps_title')}
      </h3>
      <ul className="flex flex-col gap-3">
        {unfinished.map((app) => (
          <Line
            key={app.appId}
            app={app}
            connected={false}
            arrived={checked(app, workspaces)}
            disabled={locked}
            onSetup={() => setUp(app.appId)}
            onEdit={() => go({ kind: 'app', appId: app.appId })}
          />
        ))}
      </ul>
      {addButton}
    </section>
  );

  return (
    <OGDialog
      open={open}
      triggerRef={triggerRef}
      onOpenChange={(next) => {
        if (!busy && !saving) accounts.close(next);
      }}
    >
      <OGDialogContent
        ref={setDialog}
        className="flex w-11/12 max-w-xl flex-col"
        showCloseButton={!locked}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          titleRef.current?.focus();
        }}
        onEscapeKeyDown={listed ? accounts.escape : undefined}
      >
        <OGDialogHeader className="me-10 min-w-0 flex-row items-center gap-3 space-y-0 text-start">
          {back && (
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="-ms-2"
              aria-label={localize('com_ui_back')}
              disabled={locked}
              onClick={() => show(back)}
            >
              <ChevronLeft className="size-4" aria-hidden="true" />
            </Button>
          )}
          {listed ? (
            <ProviderIcon provider="slack" />
          ) : (
            (!back || view.kind === 'setup') && <Mark icon={SlackIcon} />
          )}
          <OGDialogTitle
            ref={(node) => {
              accounts.headingRef.current = node;
              titleRef.current = node;
            }}
            tabIndex={-1}
            focusOutline="hidden"
            className="min-w-0 truncate [overflow-wrap:anywhere]"
          >
            {title}
          </OGDialogTitle>
          {view.kind === 'workspace' && first && !blocked && current && (
            <Info
              workspace={current}
              principalKey={principalKey}
              configured={first.configured}
              reached={reached}
              boundary={dialog}
            />
          )}
        </OGDialogHeader>
        {/* A view's body scrolls between the header and, on a workspace or an app, its actions. */}
        <div className="flex max-h-[70dvh] min-h-0 flex-col gap-6">
          {blocked && (
            <Body>
              <div className="flex flex-col gap-4">
                <Alert variant="info" role="status">
                  {localize(blocked)}
                </Alert>
                {addable && (
                  <Button type="button" className="self-end" disabled={locked} onClick={startNew}>
                    {localize('com_ui_slack_start_new')}
                  </Button>
                )}
              </div>
            </Body>
          )}
          {view.kind === 'workspace' && first && !blocked && !current && (
            <Body>
              <Loading />
            </Body>
          )}
          {view.kind === 'workspace' && first && !blocked && current && (
            <Workspace
              workspace={current}
              configured={first.configured}
              canManage={first.canManage}
              principalKey={principalKey}
              busy={locked}
              onReconnect={() => onInstall(current.workspaceId)}
              onRetired={() => show(LIST)}
              onEditApp={() => go({ kind: 'app', id: current.workspaceId, appId: current.appId })}
              onCheck={
                !status.hasNextPage &&
                saved.some((app) => app.appId === current.appId && !checked(app, workspaces))
                  ? () => go({ kind: 'setup', appId: current.appId, returnTo: current.workspaceId })
                  : undefined
              }
              onChooseAgent={() =>
                go({ kind: 'setup', appId: current.appId, workspaceId: current.workspaceId })
              }
            />
          )}
          {view.kind === 'app' && first && !blocked && (
            <App
              appId={view.appId}
              principalKey={principalKey}
              busy={locked}
              onRemoved={() => show(LIST)}
            />
          )}
          {view.kind === 'setup' && addable && !blocked && (
            <Setup
              view={view}
              principalKey={principalKey}
              workspaces={workspaces}
              complete={!status.hasNextPage}
              busy={locked}
              outcome={outcome}
              headingRef={headingRef}
              onView={(next) => setView({ ...next, from: view.from })}
              onInstall={(appId) => onInstall(undefined, appId)}
              onValues={(appId) => go({ kind: 'app', appId })}
              onWorkspace={finish}
              onCancel={cancel}
              onLeave={close}
            />
          )}
          {!blocked && (view.kind === 'add' || listed) && (
            <Body fade={listed && accounts.filterable}>
              {view.kind === 'add' && (rereading || (discovering && !isError)) && <Loading />}
              {view.kind === 'add' && discovering && isError && (
                <ErrorCard
                  message={localize('com_ui_slack_workspaces_load_error')}
                  action={{
                    label: localize('com_ui_retry'),
                    onClick: () => void fetchNextPage({ cancelRefetch: false }),
                  }}
                />
              )}
              {view.kind === 'add' && first && !discovering && !rereading && (
                <Add
                  principalKey={principalKey}
                  workspaces={workspaces}
                  busy={locked}
                  onSetup={setUp}
                  onEditApp={(appId) => go({ kind: 'app', appId })}
                />
              )}
              {listed && (
                <div className="flex flex-col gap-6">
                  {accounts.body}
                  {(status.isLoading ||
                    (addable && empty && (apps.isInitialLoading || rereading))) && <Loading />}
                  {status.isError && (
                    <ErrorCard
                      message={localize('com_ui_slack_workspaces_load_error')}
                      action={{
                        label: localize('com_ui_retry'),
                        onClick: () => void status.refetch(),
                      }}
                    />
                  )}
                  {first &&
                    empty &&
                    unfinished.length === 0 &&
                    !(addable && (apps.isInitialLoading || rereading)) && (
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
                  {first && empty && lines}
                  {first && !empty && (
                    <div className="flex flex-col gap-6">
                      <section className="flex flex-col gap-3">
                        <h3 className={labelVariants({ variant: 'section' })}>
                          {localize('com_ui_slack_workspaces_list')}
                        </h3>
                        <ul
                          aria-label={localize('com_ui_slack_workspaces_list')}
                          className="flex flex-col gap-3 empty:hidden"
                        >
                          {workspaces.map((workspace) => {
                            /* Two apps can join one Slack team; the app name tells them apart. */
                            const shared = workspaces.some(
                              (other) =>
                                other.teamId === workspace.teamId &&
                                other.workspaceId !== workspace.workspaceId,
                            );
                            const resumable =
                              addable && saved.some((app) => app.appId === workspace.appId);
                            return (
                              <Row
                                key={workspace.workspaceId}
                                workspace={workspace}
                                app={
                                  shared
                                    ? { name: workspace.appName, appId: workspace.appId }
                                    : undefined
                                }
                                notice={notice(workspace, first.configured)}
                                manageable={first.canManage || workspace.canManageBot === true}
                                disabled={locked}
                                onManage={() =>
                                  go({
                                    kind: 'workspace',
                                    id: workspace.workspaceId,
                                    appId: workspace.appId,
                                  })
                                }
                                onResume={
                                  resumable
                                    ? () =>
                                        go({
                                          kind: 'setup',
                                          appId: workspace.appId,
                                          workspaceId: workspace.workspaceId,
                                        })
                                    : undefined
                                }
                              />
                            );
                          })}
                        </ul>
                        <ScrollSentinel
                          hasMore={status.hasNextPage === true}
                          loading={status.isFetchingNextPage}
                          disabled={status.isError}
                          onReach={() => void status.fetchNextPage({ cancelRefetch: false })}
                        />
                        {!lines && addButton}
                        {!first.canManage && (
                          <p className="text-text-secondary text-xs">
                            {localize('com_ui_slack_workspaces_admin')}
                          </p>
                        )}
                      </section>
                      {lines}
                    </div>
                  )}
                </div>
              )}
            </Body>
          )}
          {listed && accounts.footer}
        </div>
      </OGDialogContent>
    </OGDialog>
  );
}

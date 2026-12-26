import { useEffect, useId, useRef, useState } from 'react';
import { isAxiosError } from 'axios';
import { ExternalLink, Plus } from 'lucide-react';
import { dataService, QueryKeys, MutationKeys } from 'librechat-data-provider';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Alert,
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
  Input,
  InfoHoverCard,
  Label,
  OGDialogFooter,
  Radio,
  Spinner,
  Tag,
  TooltipAnchor,
  labelVariants,
} from '@librechat/client';
import type { AgentChannel, SlackWorkspaceRouteTarget } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import { channelErrorLabel } from '~/utils/channelErrors';
import useNotify from '~/components/Channels/useNotify';
import { ThreadContextSetting } from './ThreadContext';
import { failedRead, useReload } from '~/utils/reload';
import { useLocalize, useDebounce } from '~/hooks';
import { ErrorCard } from '~/components/ui';

type Action =
  | { kind: 'assign'; replacementRevision?: string }
  | { kind: 'remove'; target: SlackWorkspaceRouteTarget }
  | { kind: 'disable' }
  | { kind: 'delete' };

const workspaceQueryKey = (principalKey: string, workspaceId?: string) => [
  QueryKeys.slackWorkspaces,
  principalKey,
  workspaceId,
];

/** Which bot and workspace a connection belongs to, under the dialog's title. */
export function WorkspaceName({
  principalKey,
  workspaceId,
}: {
  principalKey: string;
  workspaceId: string;
}) {
  const localize = useLocalize();
  const { data } = useQuery(
    workspaceQueryKey(principalKey, workspaceId),
    () => dataService.getSlackWorkspace(workspaceId),
    { retry: false },
  );
  if (!data) return null;
  const { appName, teamName, appId, teamId, status } = data.workspace;
  const label = localize('com_ui_channels_workspace_open_bot');
  return (
    <div className="text-text-secondary flex min-w-0 items-center gap-1 text-sm">
      <span className="truncate">{appName ? `${appName} · ${teamName}` : teamName}</span>
      {data.configured && status === 'active' && (
        <TooltipAnchor
          description={label}
          render={
            <Button asChild variant="ghost" size="icon-xs">
              <a
                aria-label={label}
                href={`https://slack.com/app_redirect?app=${encodeURIComponent(appId)}&team=${encodeURIComponent(teamId)}`}
                target="_blank"
                rel="noopener noreferrer"
              >
                <ExternalLink className="size-3.5" aria-hidden="true" />
              </a>
            </Button>
          }
        />
      )}
    </div>
  );
}

/** Installation credentials never enter Agent Builder; only routing and personal-link consent do. */
export default function WorkspaceChannel({
  agentId,
  initialSetup,
  channel,
  userId,
  tenantId,
  verify,
  onClose,
}: {
  agentId: string;
  initialSetup: boolean;
  channel: AgentChannel;
  userId: string;
  tenantId?: string;
  /** Rejects when a reload shows another connection than the one the action was chosen on. */
  verify: () => Promise<void>;
  onClose: () => void;
}) {
  const localize = useLocalize();
  const notify = useNotify();
  const queryClient = useQueryClient();
  const id = useId();
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const principalKey = JSON.stringify([tenantId ?? '_', userId]);
  const routesKey = [
    QueryKeys.agentChannelWorkspaceRoutes,
    principalKey,
    agentId,
    channel.channelId,
  ];
  const [specific, setSpecific] = useState(false);
  const [externalChannel, setExternalChannel] = useState('');
  const [editing, setEditing] = useState(initialSetup);
  const actionRef = useRef<HTMLButtonElement | null>(null);
  const addRef = useRef<HTMLButtonElement | null>(null);
  const [confirm, setConfirm] = useState<
    | { kind: 'delete' }
    | { kind: 'remove'; target: SlackWorkspaceRouteTarget }
    | { kind: 'assign'; replacementRevision: string }
    | null
  >(null);
  const workspace = useQuery(
    workspaceQueryKey(principalKey, channel.workspaceId),
    () => dataService.getSlackWorkspace(channel.workspaceId!),
    { retry: false },
  );
  const ownsChannel = channel.createdBy === userId;
  const status = isAxiosError(workspace.error) ? workspace.error.response?.status : undefined;
  const unavailable =
    status === 404 ||
    status === 410 ||
    (workspace.data != null &&
      (!workspace.data.configured || workspace.data.workspace.status !== 'active'));
  const accessDenied = status === 401 || status === 403;
  /** 404 means the connection was removed, or this person does not manage the bot; disconnecting
   *  a workspace ends its bot managers. */
  const hidden = status === 404;
  const available = Boolean(
    !unavailable &&
      !accessDenied &&
      workspace.data?.configured &&
      workspace.data.workspace.status === 'active',
  );
  const mayRoute =
    ownsChannel &&
    available &&
    workspace.data?.workspace.canManageBot === true &&
    channel.status !== 'deleting';
  const routes = useInfiniteQuery(
    routesKey,
    ({ pageParam }: { pageParam?: string }) =>
      dataService.getAgentChannelWorkspaceRoutes(agentId, channel.channelId, pageParam),
    {
      enabled: ownsChannel && available,
      retry: false,
      getNextPageParam: (page) => page.next,
    },
  );
  const debouncedChannel = useDebounce(externalChannel.trim(), 250);
  const settledInput = !specific || debouncedChannel === externalChannel.trim();
  const targetId = specific ? debouncedChannel : undefined;
  const validTarget = !specific || /^[CDG][A-Z0-9]{1,127}$/.test(targetId ?? '');
  const targetKey = [
    QueryKeys.agentChannelWorkspaceTarget,
    principalKey,
    agentId,
    channel.channelId,
    targetId ?? 'default',
  ];
  const target = useQuery(
    targetKey,
    () => dataService.getAgentChannelWorkspaceTarget(agentId, channel.channelId, targetId),
    { enabled: editing && mayRoute && validTarget && settledInput, retry: false },
  );
  const found = failedRead(target) ? undefined : target.data;
  const reload = useReload(target);
  const mutation = useMutation({
    mutationKey: [
      MutationKeys.agentChannelWorkspaceRoutes,
      principalKey,
      agentId,
      channel.channelId,
    ],
    mutationFn: async (action: Action) => {
      if (!mounted.current || channel.createdBy !== userId)
        throw new Error('Connection unavailable');
      if (action.kind === 'delete')
        return dataService.deleteAgentChannel(agentId, channel.channelId);
      if (action.kind === 'disable') {
        await verify();
        return dataService.disableAgentChannel(agentId, channel.channelId);
      }
      if (action.kind === 'remove')
        return dataService.removeAgentChannelWorkspaceRoute(agentId, channel.channelId, {
          externalChannelId: action.target.externalChannelId,
          expectedRevision: action.target.revision,
        });
      if (!mayRoute || !validTarget || !settledInput || !found) throw new Error('Route changed');
      const next = await reload();
      if (
        !mounted.current ||
        next.revision !== found.revision ||
        (next.occupied &&
          !next.assignedToThisChannel &&
          (!next.canReplace || action.replacementRevision !== next.revision))
      )
        throw new Error('Route changed');
      return dataService.setAgentChannelWorkspaceRoute(agentId, channel.channelId, {
        channelRevision: channel.revision,
        externalChannelId: targetId,
        expectedRevision: found.revision,
      });
    },
    onError: (error) =>
      notify.error(channelErrorLabel(error, 'com_ui_channels_workspace_route_error')),
    onSuccess: (_result, action) => {
      notify.success(
        (
          {
            assign: 'com_ui_channels_assigned',
            remove: 'com_ui_channels_assignment_removed',
            disable: 'com_ui_channels_connection_disabled',
            delete: 'com_ui_channels_connection_deleted',
          } as const
        )[action.kind],
      );
      if (mounted.current) {
        if (action.kind === 'remove') actionRef.current = addRef.current;
        setConfirm(null);
        if (action.kind !== 'remove') onClose();
      }
    },
    onSettled: async () => {
      await Promise.all([
        queryClient.invalidateQueries([QueryKeys.agentChannels, userId, tenantId, agentId]),
        queryClient.invalidateQueries(routesKey),
        queryClient.invalidateQueries([
          QueryKeys.agentChannelWorkspaceTarget,
          principalKey,
          agentId,
          channel.channelId,
        ]),
        queryClient.invalidateQueries([
          QueryKeys.slackWorkspaces,
          principalKey,
          channel.workspaceId,
        ]),
      ]);
    },
  });
  const busy = mutation.isLoading || channel.status === 'deleting';
  const deleteDisabled = mutation.isLoading || channel.status === 'deleting' || !ownsChannel;
  const listed = failedRead(routes) ? undefined : routes.data;
  const entries = listed?.pages.flatMap((page) => page.routes) ?? [];
  const reactivating = channel.status === 'disabled' && entries.length > 0;
  const replacesOther = settledInput && found?.occupied && !found.assignedToThisChannel;
  const blocked = replacesOther && found?.canReplace !== true;
  const replaceAssignmentLabel = specific
    ? 'com_ui_channels_workspace_replace_channel_assignment'
    : 'com_ui_channels_workspace_replace_assignment';
  const alreadyAssigned =
    settledInput && found?.assignedToThisChannel && channel.status === 'active';
  const assignmentDisabled =
    busy ||
    !mayRoute ||
    !validTarget ||
    !settledInput ||
    !found ||
    Boolean(blocked) ||
    Boolean(replacesOther && !found?.revision);
  let confirmationQuestion: TranslationKeys = 'com_ui_channels_workspace_delete_title';
  let confirmationTitle: TranslationKeys = 'com_ui_channels_workspace_delete_connection';
  let confirmationHelp: TranslationKeys = 'com_ui_channels_workspace_delete_confirm';
  if (confirm?.kind === 'remove') {
    confirmationQuestion = 'com_ui_channels_remove_assignment_title';
    confirmationTitle = 'com_ui_channels_workspace_remove_assignment';
    confirmationHelp = 'com_ui_channels_workspace_remove_confirm';
  } else if (confirm?.kind === 'assign') {
    confirmationQuestion = specific
      ? 'com_ui_channels_workspace_replace_channel_title'
      : 'com_ui_channels_workspace_replace_default_title';
    confirmationTitle = replaceAssignmentLabel;
    confirmationHelp = specific
      ? 'com_ui_channels_workspace_replace_channel_help'
      : 'com_ui_channels_workspace_replace_help';
  }
  return (
    <>
      {/* The padding keeps a focus ring inside the area that scrolls. */}
      <div className="-m-1 min-h-0 space-y-4 overflow-y-auto p-1 text-sm">
        {workspace.isLoading && <p role="status">{localize('com_ui_channels_loading')}</p>}
        {failedRead(workspace) && !unavailable && !accessDenied && (
          <ErrorCard
            message={localize('com_ui_channels_workspace_load_error')}
            action={{ label: localize('com_ui_retry'), onClick: () => void workspace.refetch() }}
          />
        )}
        {hidden && (
          <Alert variant="warning">
            <span>{localize('com_ui_channels_workspace_not_visible')}</span>{' '}
            {ownsChannel && <span>{localize('com_ui_channels_workspace_keep_control')}</span>}
          </Alert>
        )}
        {unavailable && !hidden && (
          <Alert variant="warning">
            <span>{localize('com_ui_channels_workspace_unavailable')}</span>{' '}
            <span>{localize('com_ui_channels_workspace_reconnect_help')}</span>
          </Alert>
        )}
        {accessDenied && (
          <Alert variant="warning">{localize('com_ui_channels_workspace_access_denied')}</Alert>
        )}
        {!ownsChannel && <p>{localize('com_ui_channels_read_only')}</p>}
        {ownsChannel && available && workspace.data?.workspace.canManageBot !== true && (
          <Alert variant="info">{localize('com_ui_channels_bot_access_required')}</Alert>
        )}
        {!editing && ownsChannel && available && (
          <section
            className="space-y-2"
            aria-labelledby={entries.length > 0 ? `${id}-routes` : undefined}
            aria-label={
              entries.length === 0
                ? localize('com_ui_channels_workspace_add_assignment')
                : undefined
            }
          >
            {entries.length > 0 && (
              <h4 id={`${id}-routes`} className={labelVariants({ variant: 'field' })}>
                {localize('com_ui_channels_workspace_routes')}
              </h4>
            )}
            {routes.isLoading && <p role="status">{localize('com_ui_channels_loading')}</p>}
            {/* A later page that failed keeps the earlier ones and still offers Retry. */}
            {(failedRead(routes) || (routes.isError && routes.hasNextPage)) && (
              <ErrorCard
                message={localize('com_ui_channels_workspace_route_error')}
                action={{ label: localize('com_ui_retry'), onClick: () => void routes.refetch() }}
              />
            )}
            {entries.length > 0 && (
              <ul className="flex flex-col gap-3">
                {entries.map((entry) => (
                  <li
                    key={entry.externalChannelId ?? 'default'}
                    className="flex items-center justify-between gap-2 py-1"
                  >
                    <span className="min-w-0 flex-1 break-all">
                      {entry.externalChannelId ?? localize('com_ui_channels_workspace_default')}
                    </span>
                    <Button
                      type="button"
                      variant="section-action"
                      size="compact"
                      disabled={busy}
                      onClick={(event) => {
                        actionRef.current = event.currentTarget;
                        setConfirm({ kind: 'remove', target: entry });
                      }}
                    >
                      {localize('com_ui_channels_workspace_remove_route')}
                    </Button>
                  </li>
                ))}
              </ul>
            )}
            {routes.hasNextPage && (
              <Button
                type="button"
                variant="outline"
                disabled={routes.isFetchingNextPage}
                onClick={() => void routes.fetchNextPage()}
              >
                {localize('com_ui_channels_workspace_more_routes')}
              </Button>
            )}
            {mayRoute &&
              (channel.status !== 'active' ||
                !entries.some((entry) => !entry.externalChannelId)) && (
                <div className="flex flex-col">
                  {/* Adding sits under the list at the right, its label in line with Remove's. */}
                  <Button
                    type="button"
                    variant={reactivating ? 'outline' : 'ghost'}
                    size={reactivating ? undefined : 'compact'}
                    className={reactivating ? 'self-start' : 'self-end'}
                    disabled={busy || !listed}
                    ref={addRef}
                    onClick={() => {
                      mutation.reset();
                      const target =
                        channel.status === 'disabled'
                          ? (entries.find((entry) => !entry.externalChannelId) ?? entries[0])
                          : undefined;
                      setSpecific(Boolean(target?.externalChannelId));
                      setExternalChannel(target?.externalChannelId ?? '');
                      setEditing(true);
                    }}
                  >
                    <Plus className="size-4" aria-hidden="true" />
                    {localize(
                      reactivating
                        ? 'com_ui_channels_activate'
                        : 'com_ui_channels_workspace_add_assignment',
                    )}
                  </Button>
                </div>
              )}
          </section>
        )}
        {!editing && ownsChannel && available && (
          <ThreadContextSetting
            channel={channel}
            userId={userId}
            tenantId={tenantId}
            disabled={mutation.isLoading || channel.status === 'deleting'}
          />
        )}
        {editing && mayRoute && (
          <section className="space-y-3" aria-labelledby={`${id}-target`}>
            <span id={`${id}-target`} className="sr-only">
              {localize('com_ui_channels_workspace_target')}
            </span>
            {alreadyAssigned && (
              <Tag
                role="status"
                variant="success"
                label={localize('com_ui_channels_workspace_assigned')}
              />
            )}
            <Radio
              fullWidth
              wrap
              aria-labelledby={`${id}-target`}
              value={specific ? 'channel' : 'default'}
              onChange={(value) => setSpecific(value === 'channel')}
              disabled={busy}
              options={[
                { value: 'default', label: localize('com_ui_channels_workspace_default') },
                { value: 'channel', label: localize('com_ui_channels_workspace_specific') },
              ]}
            />
            {specific && (
              <div className="space-y-1">
                <div className="flex items-center gap-1.5">
                  <Label variant="field" htmlFor={`${id}-channel`} className="w-auto">
                    {localize('com_ui_channels_workspace_channel_id')}
                  </Label>
                  <InfoHoverCard text={localize('com_ui_channels_workspace_channel_id_hint')} />
                </div>
                <Input
                  id={`${id}-channel`}
                  value={externalChannel}
                  maxLength={128}
                  autoComplete="off"
                  placeholder="C0123456789"
                  aria-describedby={`${id}-channel-hint`}
                  disabled={busy}
                  onChange={(event) => {
                    setExternalChannel(event.target.value);
                  }}
                />
                <p id={`${id}-channel-hint`} className="sr-only">
                  {localize('com_ui_channels_workspace_channel_id_hint')}
                </p>
              </div>
            )}
            {validTarget && target.isLoading && (
              <p role="status">{localize('com_ui_channels_loading')}</p>
            )}
            {settledInput && failedRead(target) && (
              <ErrorCard
                message={localize('com_ui_channels_workspace_route_error')}
                action={{ label: localize('com_ui_retry'), onClick: () => void target.refetch() }}
              />
            )}
            {blocked && (
              <Alert variant="warning">{localize('com_ui_channels_bot_access_required')}</Alert>
            )}
            {replacesOther && !blocked && (
              <Alert variant="warning">
                {found?.assignedAgentName
                  ? localize('com_ui_channels_workspace_occupied_named', {
                      0: found.assignedAgentName,
                    })
                  : localize('com_ui_channels_workspace_occupied')}
              </Alert>
            )}
          </section>
        )}
      </div>
      <OGDialogFooter>
        {editing && mayRoute ? (
          <>
            <Button
              type="button"
              variant="outline"
              disabled={mutation.isLoading}
              onClick={() => {
                mutation.reset();
                if (initialSetup) onClose();
                else setEditing(false);
              }}
            >
              {localize('com_ui_cancel')}
            </Button>
            {!alreadyAssigned && (
              <Button
                type="button"
                variant="submit"
                disabled={assignmentDisabled}
                aria-busy={mutation.isLoading}
                onClick={(event) => {
                  if (replacesOther && found?.revision) {
                    actionRef.current = event.currentTarget;
                    setConfirm({ kind: 'assign', replacementRevision: found.revision });
                  } else mutation.mutate({ kind: 'assign' });
                }}
              >
                {mutation.isLoading && <Spinner className="size-4" aria-hidden="true" />}
                {localize(
                  replacesOther ? replaceAssignmentLabel : 'com_ui_channels_workspace_assign',
                )}
              </Button>
            )}
          </>
        ) : (
          <>
            <Button
              type="button"
              variant="outline"
              className="me-auto"
              disabled={deleteDisabled}
              onClick={(event) => {
                actionRef.current = event.currentTarget;
                setConfirm({ kind: 'delete' });
              }}
            >
              {localize('com_ui_channels_workspace_delete_connection')}
            </Button>
            {(available || (hidden && ownsChannel)) && channel.status === 'active' && (
              <Button
                type="button"
                variant="outline"
                disabled={busy}
                onClick={() => mutation.mutate({ kind: 'disable' })}
              >
                {localize('com_ui_channels_disable')}
              </Button>
            )}
            {initialSetup && channel.status === 'pending_install' && (
              <Button type="button" variant="outline" onClick={onClose}>
                {localize('com_ui_cancel')}
              </Button>
            )}
          </>
        )}
      </OGDialogFooter>
      <AlertDialog
        open={confirm !== null}
        onOpenChange={(open) => {
          if (!open && !mutation.isLoading) setConfirm(null);
        }}
      >
        <AlertDialogContent
          className="w-11/12 max-w-md"
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (actionRef.current?.isConnected) actionRef.current.focus();
            else addRef.current?.focus();
          }}
        >
          <AlertDialogHeader>
            <AlertDialogTitle className="[overflow-wrap:anywhere]">
              {confirm?.kind === 'assign' && found?.assignedAgentName
                ? localize('com_ui_channels_workspace_replace_named', {
                    0: found.assignedAgentName,
                  })
                : localize(confirmationQuestion)}
            </AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-1 text-sm [overflow-wrap:anywhere]">
                {workspace.data?.workspace.teamName && (
                  <p className="text-text-primary font-medium">
                    {workspace.data.workspace.teamName}
                  </p>
                )}
                <p className="text-text-secondary">{localize(confirmationHelp)}</p>
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          {confirm?.kind === 'assign' && found?.revision !== confirm.replacementRevision && (
            <Alert variant="warning">
              {localize('com_ui_channels_workspace_replacement_changed')}
            </Alert>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel asChild className="mt-0">
              <Button type="button" variant="outline" disabled={mutation.isLoading}>
                {localize('com_ui_cancel')}
              </Button>
            </AlertDialogCancel>
            <Button
              type="button"
              variant={confirm?.kind === 'assign' ? 'submit' : 'destructive'}
              disabled={
                !confirm ||
                (confirm.kind === 'delete' ? deleteDisabled : busy) ||
                (confirm.kind === 'assign' &&
                  (assignmentDisabled || found?.revision !== confirm.replacementRevision))
              }
              aria-busy={mutation.isLoading}
              onClick={() => {
                if (confirm) mutation.mutate(confirm);
              }}
            >
              {mutation.isLoading && <Spinner className="size-4" aria-hidden="true" />}
              {localize(confirmationTitle)}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

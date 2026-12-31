import { useId, useRef, useState, useEffect, useCallback } from 'react';
import { dataService, MutationKeys, QueryKeys } from 'librechat-data-provider';
import { Plus, Power, User, Users, Pencil, Settings, MessagesSquare } from 'lucide-react';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Alert,
  Button,
  ControlCombobox,
  InfoHoverCard,
  Label,
  OGDialog,
  OGDialogContent,
  OGDialogTitle,
  OGDialogFooter,
  ChoiceCards,
  SlackIcon,
  TooltipAnchor,
} from '@librechat/client';
import type { AgentChannel, ChannelThreadContext } from 'librechat-data-provider';
import type { SetupStep } from './ChannelSetup';
import type { TranslationKeys } from '~/hooks';
import { useWorkspace as usePagePresentation } from '~/components/Workspace/presentation';
import { useDiscordApplicationsQuery } from '~/components/Channels/discord/queries';
import { ThreadContextField, ThreadContextSetting } from './ThreadContext';
import ChannelStatus, { statusDot, needsAttention } from './ChannelStatus';
import ChannelSetup, { ManifestView, SetupActions } from './ChannelSetup';
import { retryAction, useQueryFailure } from '~/hooks/useLoadFailure';
import WorkspaceChannel, { WorkspaceName } from './WorkspaceChannel';
import { useOpenEventConnections } from '~/components/Events/state';
import { directoryOptions } from '~/components/Channels/directory';
import Binding from '~/components/Channels/discord/Binding';
import { channelErrorLabel } from '~/utils/channelErrors';
import ActionHead, { AddLabel } from './Page/ActionHead';
import useNotify from '~/components/Channels/useNotify';
import DeleteChannelDialog from './DeleteChannelDialog';
import { failedRead, useReload } from '~/utils/reload';
import useDrainPages from '~/hooks/Nav/useDrainPages';
import { ChannelHeaderIcon } from './ChannelDetails';
import Loading from '~/components/Channels/Loading';
import List, { CompactEmpty } from './Tools/List';
import ChannelsDialog from './ChannelsDialog';
import { ErrorCard } from '~/components/ui';
import ChannelUsage from './ChannelUsage';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

const actionLabels: Record<AgentChannel['status'], TranslationKeys> = {
  pending_install: 'com_ui_channels_setup',
  active: 'com_ui_channels_manage',
  disabled: 'com_ui_channels_manage',
  deleting: 'com_ui_channels_manage',
};

const modeLabels: Record<AgentChannel['credentialMode'], TranslationKeys> = {
  per_user: 'com_ui_channel_link_per_user',
  shared: 'com_ui_channel_link_shared',
};

function modeOptions(localize: (key: TranslationKeys) => string) {
  return [
    {
      value: 'per_user',
      label: localize('com_ui_channel_link_per_user'),
      description: localize('com_ui_channels_per_user_help'),
      icon: <Users className="size-5" strokeWidth={1.5} />,
    },
    {
      value: 'shared',
      label: localize('com_ui_channel_link_shared'),
      description: localize('com_ui_channels_owner_help'),
      icon: <User className="size-5" strokeWidth={1.5} />,
    },
  ];
}

function channelActionLabel(channel: AgentChannel, userId: string): TranslationKeys {
  if (channel.createdBy !== userId) return 'com_ui_channels_read_only';
  if (channel.workspaceId) return 'com_ui_channels_manage';
  return actionLabels[channel.status];
}

/** Managing is an icon with a tooltip; setting up and read-only stay as words. */
function RowAction({
  label,
  disabled,
  onOpen,
}: {
  label: TranslationKeys;
  disabled: boolean;
  onOpen: (button: HTMLButtonElement) => void;
}) {
  const localize = useLocalize();
  if (label !== 'com_ui_channels_manage') {
    return (
      <Button
        type="button"
        variant="ghost"
        size="xs"
        disabled={disabled}
        onClick={(event) => onOpen(event.currentTarget)}
      >
        {localize(label)}
      </Button>
    );
  }
  return (
    <TooltipAnchor
      description={localize(label)}
      render={
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={localize(label)}
          disabled={disabled}
          onClick={(event) => onOpen(event.currentTarget)}
        >
          <Settings className="size-3.5" aria-hidden="true" />
        </Button>
      }
    />
  );
}

/** A workspace whose bot this person may connect an agent to. */
const usable = (workspace: { status: string; canManageBot?: boolean }) =>
  workspace.status === 'active' && workspace.canManageBot === true;

function Channel({
  agentId,
  channel,
  onClose,
  userId,
  tenantId,
  verify,
  isAdmin,
}: {
  agentId: string;
  channel: AgentChannel;
  onClose: () => void;
  userId: string;
  tenantId?: string;
  /** Rejects when a reload shows another connection than the one the action was chosen on. */
  verify: () => Promise<void>;
  isAdmin: boolean;
}) {
  const localize = useLocalize();
  const notify = useNotify();
  const queryClient = useQueryClient();
  const id = useId();
  const [panel, setPanel] = useState<'setup' | 'mode' | null>(
    channel.status === 'pending_install' ? 'setup' : null,
  );
  const setup = panel === 'setup';
  const modeView = panel === 'mode';
  const [confirmAction, setConfirmAction] = useState<'disable' | 'mode' | 'delete' | null>(null);
  const confirmTriggerRef = useRef<HTMLButtonElement | null>(null);
  const [modeChoice, setModeChoice] = useState<AgentChannel['credentialMode']>(
    channel.credentialMode,
  );
  const [step, setStep] = useState<SetupStep>(1);
  const [appId, setAppId] = useState(channel.slack?.appId ?? '');
  const [botToken, setBotToken] = useState('');
  const [signingSecret, setSigningSecret] = useState('');
  const credentials = useRef({ botToken: '', signingSecret: '' });
  const active = useRef(true);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
      credentials.current = { botToken: '', signingSecret: '' };
    };
  }, []);
  const manifest = useQuery(
    [QueryKeys.agentChannelManifest, userId, tenantId, agentId, channel.channelId],
    () => dataService.getAgentChannelManifest(agentId, channel.channelId),
    { retry: false },
  );
  const needsSigningSecret = manifest.data?.settings.socket_mode_enabled === false;
  let signingLabel: TranslationKeys = 'com_ui_channels_signing_secret';
  if (needsSigningSecret) signingLabel = 'com_ui_channels_signing_secret_required';
  else if (manifest.data?.settings.socket_mode_enabled === true)
    signingLabel = 'com_ui_channels_signing_secret_optional';
  const canActivate =
    manifest.data !== undefined &&
    !failedRead(manifest) &&
    Boolean(appId.trim() && botToken.trim() && (!needsSigningSecret || signingSecret.trim()));
  const botName = manifest.data?.features.bot_user.display_name;
  const manifestText = manifest.data ? JSON.stringify(manifest.data, null, 2) : '';
  const [manifestCopied, setManifestCopied] = useState(false);
  const copyManifest = () => {
    void navigator.clipboard?.writeText(manifestText).then(() => {
      if (!active.current) return;
      setManifestCopied(true);
      setTimeout(() => {
        if (active.current) setManifestCopied(false);
      }, 3000);
    });
  };
  const readiness = useRef(canActivate);
  readiness.current = canActivate;
  const clearCredentials = () => {
    credentials.current = { botToken: '', signingSecret: '' };
    if (!active.current) return;
    setBotToken('');
    setSigningSecret('');
  };
  const reloadManifest = useReload(manifest);
  const mutation = useMutation({
    mutationKey: [MutationKeys.agentChannels, userId, tenantId, agentId, channel.channelId],
    /** Credentials are cleared after every attempt, so a failed activation returns to entering them. */
    onError: (error, action) => {
      notify.error(channelErrorLabel(error));
      if (action === 'activate') setStep(2);
      /* A refusal can mean the connection changed, so it is read again. */
      return queryClient.invalidateQueries([QueryKeys.agentChannels, userId, tenantId, agentId]);
    },
    // Cached callbacks retain only a revocable holder, never render snapshots of secrets.
    mutationFn: async (action: 'activate' | 'disable' | 'mode' | 'delete') => {
      try {
        if (!active.current || channel.createdBy !== userId) throw new Error('Channel unavailable');
        if (action === 'delete')
          return await dataService.deleteAgentChannel(agentId, channel.channelId);
        /* Read at the click, so nothing typed while a reload runs joins this attempt. */
        const token = credentials.current.botToken.trim();
        const secret = credentials.current.signingSecret.trim();
        const settings = action === 'activate' ? (await reloadManifest()).settings : undefined;
        await verify();
        if (!active.current) throw new Error('Channel unavailable');
        if (action === 'mode') {
          if (!channel.revision || channel.status !== 'disabled')
            throw new Error('Channel mode changed');
          return await dataService.changeAgentChannelMode(
            agentId,
            channel.channelId,
            modeChoice,
            channel.revision,
          );
        }
        if (action === 'activate') {
          const required = settings?.socket_mode_enabled === false;
          if (!readiness.current || !token || (required && !secret))
            throw new Error('Channel activation unavailable');
          const slack = {
            appId: appId.trim(),
            botToken: token,
            ...(secret ? { signingSecret: secret } : {}),
          };
          // Consume the form before dispatch; only the pending HTTP invocation owns its payload.
          clearCredentials();
          return await dataService.activateAgentChannel(agentId, channel.channelId, { slack });
        }
        return await dataService.disableAgentChannel(agentId, channel.channelId);
      } finally {
        clearCredentials();
      }
    },
    onSuccess: async (_data, action) => {
      notify.success(
        (
          {
            activate: 'com_ui_channels_connection_activated',
            disable: 'com_ui_channels_connection_disabled',
            mode: 'com_ui_channels_mode_saved',
            delete: 'com_ui_channels_connection_deleted',
          } as const
        )[action],
      );
      // Disabling to change the identity stays in this dialog and lands on the cards.
      const changeMode = action === 'disable' && confirmAction === 'mode';
      if (active.current) {
        if (!changeMode) {
          setConfirmAction(null);
          onClose();
        }
      }
      await queryClient.invalidateQueries([QueryKeys.agentChannels, userId, tenantId, agentId]);
      await queryClient.invalidateQueries([
        QueryKeys.agentChannelManifest,
        userId,
        tenantId,
        agentId,
        channel.channelId,
      ]);
      if (changeMode && active.current) {
        setConfirmAction(null);
        setModeChoice(channel.credentialMode);
        setPanel('mode');
      }
    },
  });
  const busy = mutation.isLoading || channel.status === 'deleting';
  const manifestProps = {
    loading: manifest.isLoading,
    failed: failedRead(manifest),
    onRetry: () => void manifest.refetch(),
    text: manifest.data ? manifestText : '',
    copied: manifestCopied,
    onCopy: copyManifest,
  };
  const confirmCopy: Record<
    'delete' | 'mode' | 'disable',
    { title: TranslationKeys; description: TranslationKeys; confirmLabel: TranslationKeys }
  > = {
    delete: {
      title: 'com_ui_channels_delete_title',
      description: 'com_ui_channels_delete_confirm',
      confirmLabel: 'com_ui_delete',
    },
    mode: {
      title: 'com_ui_channels_mode_disable_title',
      description: 'com_ui_channels_mode_disable_first',
      confirmLabel: 'com_ui_channels_mode_disable_confirm',
    },
    disable: {
      title: 'com_ui_channels_disable_title',
      description: 'com_ui_channels_disable_confirm',
      confirmLabel: 'com_ui_channels_disable',
    },
  };
  const copy = confirmCopy[confirmAction ?? 'disable'];
  return (
    <>
      {/* The padding keeps a card's focus ring inside the area that scrolls. */}
      <div className="-m-1 min-h-0 space-y-4 overflow-y-auto p-1">
        {needsAttention(channel) && (
          <Alert variant="warning" role="status">
            {localize(
              channel.slack?.appIdVerified === false
                ? 'com_ui_channels_app_mismatch'
                : 'com_ui_channels_app_unconfirmed',
            )}
          </Alert>
        )}
        {mutation.isError && mutation.variables === 'activate' && (
          <p className="text-text-secondary text-sm">
            {localize('com_ui_channels_activation_retry')}
          </p>
        )}
        {modeView && (
          <div className="space-y-3">
            <ChoiceCards
              options={modeOptions(localize)}
              value={modeChoice}
              onChange={(value) => setModeChoice(value as AgentChannel['credentialMode'])}
              disabled={busy}
              aria-label={localize('com_ui_channel_link_mode')}
            />
            <p className="text-text-secondary text-xs">
              {localize('com_ui_channel_link_mode_confirm')}
            </p>
          </div>
        )}
        {!modeView && (
          <>
            {channel.status === 'active' && botName && (
              <ChannelUsage
                name={botName}
                perUser={channel.credentialMode === 'per_user'}
                isAdmin={isAdmin}
              />
            )}
            {setup ? (
              <ChannelSetup
                id={id}
                step={step}
                manifest={manifestProps}
                botName={botName}
                isAdmin={isAdmin}
                appId={appId}
                onAppId={setAppId}
                botToken={botToken}
                onBotToken={(value) => {
                  credentials.current.botToken = value;
                  setBotToken(value);
                }}
                signingSecret={signingSecret}
                onSigningSecret={(value) => {
                  credentials.current.signingSecret = value;
                  setSigningSecret(value);
                }}
                signingLabel={signingLabel}
                needsSigningSecret={needsSigningSecret}
                busy={busy}
              />
            ) : (
              <div className="space-y-3 empty:hidden">
                {(channel.status === 'active' || channel.status === 'disabled') && (
                  <div className="flex items-center justify-between gap-2 text-sm">
                    <span className="text-text-secondary flex min-w-0 items-center gap-2">
                      {channel.credentialMode === 'shared' ? (
                        <User className="size-4 shrink-0" aria-hidden="true" />
                      ) : (
                        <Users className="size-4 shrink-0" aria-hidden="true" />
                      )}
                      <span className="truncate">
                        {localize(modeLabels[channel.credentialMode])}
                      </span>
                    </span>
                    <div className="-me-1.5">
                      <TooltipAnchor
                        description={localize('com_ui_channel_link_change_mode')}
                        render={
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-xs"
                            aria-label={localize('com_ui_channel_link_change_mode')}
                            disabled={busy}
                            onClick={(event) => {
                              clearCredentials();
                              if (channel.status === 'active') {
                                confirmTriggerRef.current = event.currentTarget;
                                mutation.reset();
                                setConfirmAction('mode');
                                return;
                              }
                              setModeChoice(channel.credentialMode);
                              setPanel('mode');
                            }}
                          >
                            <Pencil className="size-3.5" aria-hidden="true" />
                          </Button>
                        }
                      />
                    </div>
                  </div>
                )}
                {(channel.status === 'active' || channel.status === 'disabled') && (
                  <ThreadContextSetting
                    channel={channel}
                    userId={userId}
                    tenantId={tenantId}
                    disabled={mutation.isLoading}
                  />
                )}
                <div className="empty:hidden">
                  <ManifestView
                    id={id}
                    {...manifestProps}
                    defaultOpen={false}
                    copyClassName="-me-1.5"
                  />
                </div>
              </div>
            )}
          </>
        )}
      </div>
      <OGDialogFooter>
        {modeView && (
          <>
            <Button type="button" variant="outline" disabled={busy} onClick={() => setPanel(null)}>
              {localize('com_ui_cancel')}
            </Button>
            <Button
              type="button"
              variant="submit"
              disabled={busy || !channel.revision || modeChoice === channel.credentialMode}
              onClick={() => mutation.mutate('mode')}
            >
              {localize('com_ui_save')}
            </Button>
          </>
        )}
        {!modeView && (!setup || (step === 1 && channel.status !== 'active')) && (
          <Button
            type="button"
            variant="outline"
            className="me-auto"
            disabled={mutation.isLoading || channel.status === 'deleting'}
            onClick={(event) => {
              confirmTriggerRef.current = event.currentTarget;
              mutation.reset();
              setConfirmAction('delete');
            }}
          >
            {localize('com_ui_channels_delete_connection')}
          </Button>
        )}
        {setup && (
          <SetupActions
            step={step}
            onStep={setStep}
            busy={busy}
            canActivate={canActivate}
            alreadyActive={channel.status === 'active'}
            onActivate={() => mutation.mutate('activate')}
          />
        )}
        {channel.status !== 'active' && !setup && !modeView && (
          <Button
            type="button"
            variant="submit"
            disabled={busy}
            onClick={() => {
              clearCredentials();
              mutation.reset();
              setStep(1);
              setPanel('setup');
            }}
          >
            {localize('com_ui_channels_setup')}
          </Button>
        )}
        {channel.status === 'active' && !modeView && (
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            onClick={(event) => {
              confirmTriggerRef.current = event.currentTarget;
              mutation.reset();
              setConfirmAction('disable');
            }}
          >
            <Power className="size-theme-icon" aria-hidden="true" />
            {localize('com_ui_channels_disable')}
          </Button>
        )}
      </OGDialogFooter>
      <DeleteChannelDialog
        open={confirmAction != null}
        onOpenChange={(open) => {
          if (!open && !mutation.isLoading) setConfirmAction(null);
        }}
        onConfirm={() => mutation.mutate(confirmAction === 'delete' ? 'delete' : 'disable')}
        loading={mutation.isLoading}
        triggerRef={confirmTriggerRef}
        title={copy.title}
        description={copy.description}
        confirmLabel={copy.confirmLabel}
      />
    </>
  );
}

/** The host controls feature availability and SHARE permission. */
interface ChannelsProps {
  discord?: boolean;
  agentId?: string;
  userId: string;
  tenantId?: string;
  /** Admins also see what the deployment must run for Slack to reach LibreChat. */
  isAdmin?: boolean;
}
export default function Channels(props: ChannelsProps) {
  return (
    <OwnedChannels key={JSON.stringify([props.userId, props.tenantId, props.agentId])} {...props} />
  );
}
function OwnedChannels({
  agentId,
  userId,
  tenantId,
  isAdmin = false,
  discord = false,
}: ChannelsProps) {
  const localize = useLocalize();
  const notify = useNotify();
  /** Full-page presentation; named apart from the Slack workspace state below. */
  const page = usePagePresentation();
  const queryClient = useQueryClient();
  const id = useId();
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const restoreFocusRef = useRef(true);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const [contentElement, setContentElement] = useState<HTMLDivElement | null>(null);
  const setContentRef = useCallback((element: HTMLDivElement | null) => {
    contentRef.current = element;
    setContentElement(element);
  }, []);
  const openIntegrations = useOpenEventConnections();
  const [handoff, setHandoff] = useState<{
    epoch: number;
    trigger: HTMLButtonElement | null;
  }>({ epoch: 0, trigger: null });
  useEffect(() => {
    if (handoff.epoch === 0) return;
    // Remounting both Radix dialogs via `handoff.epoch` immediately tears down their
    // capture-phase Escape listeners and scroll locks; yielding one macrotask lets
    // Radix FocusScope's own setTimeout(0) unmount cleanup drain before Settings opens.
    const timer = window.setTimeout(() => {
      restoreFocusRef.current = true;
      openIntegrations({ trigger: handoff.trigger });
    }, 0);
    return () => window.clearTimeout(timer);
  }, [handoff, openIntegrations]);
  const [dialog, setDialog] = useState<string | null>(null);
  const [newWorkspaceConnection, setNewWorkspaceConnection] = useState<string | null>(null);
  const [credentialMode, setCredentialMode] = useState<AgentChannel['credentialMode']>('per_user');
  const [threadContext, setThreadContext] = useState<ChannelThreadContext>('everyone');
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [workspaceId, setWorkspaceId] = useState('');
  const slackPrincipal = JSON.stringify([tenantId ?? '_', userId]);
  // Share the settings cache, but only look ahead far enough to offer a usable bot.
  const workspaceKey = [QueryKeys.slackWorkspaces, slackPrincipal];
  const workspaces = useInfiniteQuery(
    workspaceKey,
    ({ pageParam }: { pageParam?: string }) => dataService.getSlackWorkspaces(pageParam),
    {
      ...directoryOptions(page),
      enabled: Boolean(agentId && userId),
      retry: false,
      retryOnMount: false,
    },
  );
  const refreshingSlack = page && workspaces.isFetching && !workspaces.isFetchedAfterMount;
  const directory = failedRead(workspaces) ? undefined : workspaces.data;
  const workspaceStatus = directory?.pages[0];
  // Both directories require the same global management right. A failed Slack
  // request says nothing about that right, so still try Discord independently.
  const discordPrincipal = JSON.stringify([tenantId ?? null, userId]);
  const discordAccess = useDiscordApplicationsQuery(
    discordPrincipal,
    Boolean(
      discord && agentId && userId && (!page || workspaceStatus?.canManage || workspaces.isError),
    ),
    page,
  );
  const discordQuery = discordAccess.query;
  const canBindDiscord = discordAccess.available && !discordQuery.isLoading;
  const workspacesFailure = useQueryFailure(workspaces, slackPrincipal, workspaceKey);
  const discordFailure = useQueryFailure(
    discordAccess.available ? discordQuery : {},
    discordPrincipal,
    [QueryKeys.discordApplications, discordPrincipal],
  );
  const refreshingDiscord = discordQuery.isFetching && !discordQuery.isFetchedAfterMount;
  const discordReady =
    page &&
    canBindDiscord &&
    !refreshingDiscord &&
    !failedRead(discordQuery) &&
    discordQuery.data?.pages.some(({ applications }) =>
      applications.some((app) => app.healthStatus !== 'token_invalid'),
    ) === true;
  const hasDiscord = page ? discordReady : canBindDiscord && discordAccess.hasApplications;
  const checkingDiscord = page && discordAccess.available && !discordReady && !discordQuery.isError;
  useDrainPages({
    active: checkingDiscord && !discordQuery.isFetching,
    hasNextPage: discordQuery.hasNextPage === true,
    isFetchingNextPage: discordQuery.isFetchingNextPage,
    isError: discordQuery.isError,
    fetchNextPage: discordQuery.fetchNextPage,
  });
  const [botPickerOpen, setBotPickerOpen] = useState(false);
  const allWorkspaces = workspaces.data?.pages.flatMap((page) => page.workspaces) ?? [];
  const workspaceById = new Map(
    allWorkspaces.map((workspace) => [workspace.workspaceId, workspace]),
  );
  const availableWorkspaces = allWorkspaces.filter(usable);
  const useWorkspace = workspaceStatus?.configured === true;
  const hasSlack =
    useWorkspace && !refreshingSlack && directory != null && availableWorkspaces.length > 0;
  // A non-admin can have an individual bot grant. The list is filtered by the server.
  const mayManage = workspaceStatus?.canManage || allWorkspaces.some((bot) => bot.canManageBot);
  const checkingSlack = page && useWorkspace && mayManage && !hasSlack && !workspaces.isError;
  useDrainPages({
    active: (botPickerOpen || checkingSlack) && !workspaces.isFetching,
    hasNextPage: workspaces.hasNextPage === true,
    isFetchingNextPage: workspaces.isFetchingNextPage,
    isError: workspaces.isError,
    fetchNextPage: workspaces.fetchNextPage,
  });
  const slack = !page || (directory != null && (!useWorkspace || hasSlack || mayManage));
  const offerDiscord = page
    ? hasDiscord || (canBindDiscord && discordQuery.isSuccess)
    : canBindDiscord;
  const pending =
    page &&
    !!agentId &&
    (workspaces.isLoading ||
      refreshingSlack ||
      (checkingSlack && workspaces.hasNextPage) ||
      (checkingDiscord &&
        (discordQuery.isLoading || refreshingDiscord || discordQuery.hasNextPage)));
  const discordFailed = page && discordAccess.available && discordFailure != null;
  const slackFailed = page && workspacesFailure != null;

  const botName = (workspace: (typeof availableWorkspaces)[number]) =>
    workspace.appName?.trim() ||
    localize('com_ui_channels_slack_app_fallback', { 0: workspace.appId });
  const channelLabel = (channel: AgentChannel) => {
    const workspace = channel.workspaceId ? workspaceById.get(channel.workspaceId) : undefined;
    if (!workspace) return { title: localize('com_ui_channels_slack'), subtitle: undefined };
    const appName = workspace.appName?.trim();
    return appName
      ? { title: appName, subtitle: workspace.teamName }
      : { title: workspace.teamName, subtitle: undefined };
  };
  const openSettings = () => {
    restoreFocusRef.current = false;
    setLibraryOpen(false);
    setDialog(null);
    setHandoff((current) => ({
      epoch: current.epoch + 1,
      trigger: triggerRef.current,
    }));
  };
  const selectedWorkspace = availableWorkspaces.find(
    (workspace) => workspace.workspaceId === workspaceId,
  );
  const channels = useQuery(
    [QueryKeys.agentChannels, userId, tenantId, agentId],
    () => dataService.listAgentChannels(agentId!),
    {
      enabled: Boolean(agentId && userId),
      retry: false,
      // Presentation refresh only; the server owns deletion recovery and its timeouts.
      refetchInterval: (data, query) =>
        query.state.status !== 'error' && data?.some((channel) => channel.status === 'deleting')
          ? 2_000
          : false,
      refetchIntervalInBackground: false,
    },
  );
  const reloadChannels = useReload(channels);
  const channelsFailure = useQueryFailure(channels, agentId);
  const reloadWorkspaces = useReload(workspaces);
  const create = useMutation({
    mutationKey: [MutationKeys.agentChannels, userId, tenantId, agentId],
    mutationFn: async () => {
      if (!agentId || !userId) throw new Error('Channel owner unavailable');
      await reloadChannels();
      const { pages } = await reloadWorkspaces();
      if ((pages[0]?.configured === true) !== useWorkspace)
        throw new Error('Workspace unavailable');
      if (useWorkspace) {
        const chosen = pages
          .flatMap((page) => page.workspaces)
          .find((workspace) => workspace.workspaceId === workspaceId);
        if (!chosen || !usable(chosen)) throw new Error('Workspace unavailable');
        return dataService.createWorkspaceAgentChannel(agentId, workspaceId, threadContext);
      }
      return dataService.createAgentChannel(agentId, credentialMode, threadContext);
    },
    onError: (error) => notify.error(channelErrorLabel(error)),
    onSuccess: async (channel) => {
      notify.success('com_ui_channels_connection_created');
      queryClient.setQueryData<AgentChannel[]>(
        [QueryKeys.agentChannels, userId, tenantId, agentId],
        (current) => [
          ...(current ?? []).filter((entry) => entry.channelId !== channel.channelId),
          channel,
        ],
      );
      setNewWorkspaceConnection(channel.workspaceId ? channel.channelId : null);
      setDialog(channel.channelId);
      await queryClient.invalidateQueries([QueryKeys.agentChannels, userId, tenantId, agentId]);
    },
  });
  const connections = failedRead(channels) ? undefined : channels.data;
  const selected = connections?.find((channel) => channel.channelId === dialog);
  /** Refuses an action when a reload shows another connection than the one it was chosen on. */
  const verify = async (shown: AgentChannel) => {
    const next = (await reloadChannels()).find((entry) => entry.channelId === shown.channelId);
    if (next?.revision !== shown.revision || next?.status !== shown.status)
      throw new Error('Channel changed');
  };
  const connectionTitle =
    selected?.status === 'pending_install' &&
    (!selected.workspaceId || newWorkspaceConnection === selected.channelId)
      ? 'com_ui_channels_setup_title'
      : 'com_ui_channels_manage';
  /** A dialog with its own Cancel has no X: adding a connection, and finishing a new one. */
  const closable =
    dialog !== 'add' &&
    !(selected?.workspaceId && connectionTitle === 'com_ui_channels_setup_title');
  const openDiscord = (button: HTMLButtonElement) => {
    triggerRef.current = button;
    setDialog('discord');
  };
  const renderConnection = (channel: AgentChannel) => {
    const { title, subtitle } = channelLabel(channel);
    const attention = needsAttention(channel);
    const disabled = channel.status === 'deleting' || channel.createdBy !== userId;
    const open = (button: HTMLButtonElement) => {
      triggerRef.current = button;
      setNewWorkspaceConnection(null);
      setDialog(channel.channelId);
    };
    const label = channelActionLabel(channel, userId);
    const content = (
      <>
        <span className="relative shrink-0" aria-hidden="true">
          <span className="border-border-light bg-surface-secondary text-text-primary flex size-7 items-center justify-center rounded-md border">
            <SlackIcon className="size-4" />
          </span>
          <span className={statusDot(channel.status, attention)} />
        </span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="text-text-primary truncate text-sm font-medium">{title}</span>
          {subtitle && channel.status === 'active' && (
            <span className="text-text-secondary truncate text-xs">{subtitle}</span>
          )}
          <ChannelStatus
            status={channel.status}
            attention={attention}
            pendingLabel={
              channel.workspaceId ? 'com_ui_channels_workspace_not_assigned' : undefined
            }
            dot={false}
            /* An active connection is the quiet default and the dot says it; every other
               state needs an action, so its name is shown, not left to the dot's color. */
            className={channel.status === 'active' && !attention ? 'sr-only' : undefined}
          />
        </span>
      </>
    );
    if (page) {
      return (
        <div className="hover:bg-surface-hover rounded-lg">
          <Button
            type="button"
            variant="row-content"
            className="h-12 w-full"
            disabled={disabled}
            onClick={(event) => open(event.currentTarget)}
          >
            {content}
            <span className="sr-only">{localize(label)}</span>
          </Button>
        </div>
      );
    }
    return (
      <li
        key={channel.channelId}
        className="group hover:bg-surface-secondary flex items-center gap-2.5 rounded-lg px-2 py-1.5"
      >
        {content}
        <div className="flex shrink-0 items-center">
          <div className="no-touch:opacity-0 grouped-focus-visible:opacity-100 flex items-center group-hover:opacity-100">
            <RowAction label={label} disabled={disabled} onOpen={open} />
          </div>
        </div>
      </li>
    );
  };
  const addButton = (
    <Button
      type="button"
      variant="section-add"
      className="shrink-0"
      disabled={!agentId || !userId || !connections || pending || (!slack && !offerDiscord)}
      aria-label={localize('com_ui_channels_add')}
      onClick={(event) => {
        triggerRef.current = event.currentTarget;
        setLibraryOpen(true);
      }}
    >
      <Plus data-add-icon="" className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
      {page ? <AddLabel label={localize('com_ui_channels_add')} /> : localize('com_ui_add')}
    </Button>
  );
  return (
    <section
      aria-labelledby={`${id}-heading`}
      className={cn('flex flex-col gap-2', !page && 'mb-3')}
    >
      {page ? (
        <ActionHead
          id={`${id}-heading`}
          label={localize('com_ui_channels_title')}
          info={localize('com_ui_channels_description')}
        >
          {addButton}
        </ActionHead>
      ) : (
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1.5">
            <h3
              id={`${id}-heading`}
              className="text-text-secondary text-2xs truncate font-medium tracking-wide uppercase"
            >
              {localize('com_ui_channels_title')}
            </h3>
            <InfoHoverCard text={localize('com_ui_channels_description')} />
          </div>
          {addButton}
        </div>
      )}
      {!page && hasDiscord && (
        <Button
          size="sm"
          type="button"
          variant="outline"
          onClick={(event) => openDiscord(event.currentTarget)}
        >
          {localize('com_ui_discord_manage_channels')}
        </Button>
      )}
      {agentId &&
        ((channels.isLoading && channelsFailure == null) ||
          (pending && !slackFailed && !discordFailed)) && (
          <p role="status" className="text-text-secondary text-xs">
            {localize('com_ui_channels_loading')}
          </p>
        )}
      {/* Also after a failed reload: Retry restarts the polling a failed read stops. */}
      {channelsFailure && (
        <ErrorCard
          message={localize('com_ui_channels_list_error')}
          manualRetryFailed={channelsFailure.manualRetryFailed}
          action={retryAction(channelsFailure, localize('com_ui_retry'))}
        />
      )}
      {discordFailed && discordFailure && (
        <ErrorCard
          message={localize('com_ui_discord_management_error')}
          manualRetryFailed={discordFailure.manualRetryFailed}
          action={retryAction(discordFailure, localize('com_ui_retry'))}
        />
      )}
      {slackFailed && workspacesFailure && (
        <ErrorCard
          message={localize('com_ui_channels_workspace_load_error')}
          manualRetryFailed={workspacesFailure.manualRetryFailed}
          action={retryAction(workspacesFailure, localize('com_ui_retry'))}
        />
      )}
      {page &&
        !pending &&
        !slackFailed &&
        !discordFailed &&
        !hasDiscord &&
        channelsFailure == null &&
        (!agentId || connections?.length === 0) && (
          <CompactEmpty icon={MessagesSquare} title={localize('com_ui_channels_empty')} />
        )}
      {connections != null &&
        connections.length > 0 &&
        (page ? (
          <List
            minRows={1}
            items={connections}
            getKey={(channel) => channel.channelId}
            renderItem={renderConnection}
            resetKey={agentId}
          />
        ) : (
          <ul className="flex flex-col gap-0.5">{connections.map(renderConnection)}</ul>
        ))}
      {page && (hasDiscord || hasSlack) && (
        <div className="-mx-2 flex flex-wrap gap-1">
          {hasDiscord && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={(event) => openDiscord(event.currentTarget)}
            >
              {localize('com_ui_discord_manage_channels')}
            </Button>
          )}
          {hasSlack && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={(event) => {
                triggerRef.current = event.currentTarget;
                openSettings();
              }}
            >
              {localize('com_ui_channels_manage_slack')}
            </Button>
          )}
        </div>
      )}
      <ChannelsDialog
        key={`library-${handoff.epoch}`}
        discord={offerDiscord}
        slack={slack}
        open={libraryOpen}
        triggerRef={triggerRef}
        onOpenChange={setLibraryOpen}
        onSelect={(kind) => {
          setLibraryOpen(false);
          if (kind === 'discord') {
            setDialog('discord');
            return;
          }
          create.reset();
          setCredentialMode('per_user');
          setWorkspaceId('');
          setThreadContext('everyone');
          setDialog('add');
        }}
      />
      <OGDialog
        key={`channel-${handoff.epoch}`}
        open={dialog !== null}
        onOpenChange={(open) => {
          if (!open && !create.isLoading) setDialog(null);
        }}
      >
        <OGDialogContent
          ref={setContentRef}
          tabIndex={-1}
          className="w-11/12 max-w-2xl grid-cols-1 overflow-visible"
          showCloseButton={closable}
          focusOutline="hidden"
          aria-describedby={undefined}
          onOpenAutoFocus={(event) => {
            // Focus the dialog itself: the first control is the details icon, and focusing it
            // would open its hover card the moment the dialog appears.
            event.preventDefault();
            contentRef.current?.focus();
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (restoreFocusRef.current) triggerRef.current?.focus();
            restoreFocusRef.current = true;
          }}
        >
          <div className="flex max-h-[calc(90dvh-3rem)] min-w-0 flex-col gap-4">
            <div className={cn('flex items-center gap-3', closable && 'pe-10')}>
              {dialog !== 'add' && selected && (
                <ChannelHeaderIcon channel={selected} onOpen={() => void channels.refetch()} />
              )}
              <div className="min-w-0 space-y-1">
                <OGDialogTitle>
                  {dialog === 'discord'
                    ? localize('com_ui_discord_channels')
                    : localize(dialog === 'add' ? 'com_ui_channels_add_slack' : connectionTitle)}
                </OGDialogTitle>
                {dialog !== 'add' && selected?.workspaceId && (
                  <WorkspaceName
                    principalKey={JSON.stringify([tenantId ?? '_', userId])}
                    workspaceId={selected.workspaceId}
                  />
                )}
              </div>
            </div>
            <div
              className="flex min-h-0 flex-1 flex-col gap-4"
              onKeyDown={(event) => {
                // The builder owns a form; credentials must never submit that form.
                if (event.key === 'Enter' && event.target instanceof HTMLInputElement)
                  event.preventDefault();
              }}
            >
              {dialog === 'discord' && agentId && canBindDiscord && (
                <Binding
                  agentId={agentId}
                  principal={discordPrincipal}
                  portal={contentElement}
                  openSettings={openSettings}
                />
              )}
              {dialog === 'add' && (
                <>
                  <div className="-m-1 min-h-0 space-y-4 overflow-y-auto p-1">
                    {workspaces.isLoading && workspacesFailure == null && (
                      <Loading label="com_ui_channels_loading" />
                    )}
                    {/* A later page that failed keeps the earlier ones and still offers Retry. */}
                    {workspacesFailure &&
                      (failedRead(workspaces) ||
                        workspaces.data === undefined ||
                        workspaces.hasNextPage) && (
                        <ErrorCard
                          message={localize('com_ui_channels_workspace_load_error')}
                          manualRetryFailed={workspacesFailure.manualRetryFailed}
                          action={retryAction(workspacesFailure, localize('com_ui_retry'))}
                        />
                      )}
                    {directory && useWorkspace && (
                      <div className="space-y-3">
                        <div className="flex items-center gap-1.5">
                          <Label variant="field" htmlFor={`${id}-bot`} className="w-auto">
                            {localize('com_ui_channels_slack_bot')}
                          </Label>
                          <InfoHoverCard
                            className={page ? '[&_svg]:size-3.5' : undefined}
                            text={localize('com_ui_channels_workspace_identity')}
                          />
                        </div>
                        {availableWorkspaces.length === 0 ? (
                          <Alert variant="info">
                            {localize('com_ui_channels_workspace_connect_first')}{' '}
                            {/* A member with no workspace gets no Slack row there, so nothing to open. */}
                            {(workspaces.data?.pages[0]?.canManage !== false ||
                              allWorkspaces.length > 0) && (
                              <Button type="button" variant="alert-action" onClick={openSettings}>
                                {localize('com_ui_channels_open_slack_settings')}
                              </Button>
                            )}
                          </Alert>
                        ) : (
                          <ControlCombobox
                            selectId={`${id}-bot`}
                            selectedValue={workspaceId}
                            displayValue={
                              selectedWorkspace ? botName(selectedWorkspace) : undefined
                            }
                            selectPlaceholder={localize('com_ui_channels_slack_bot_choose')}
                            searchPlaceholder={localize('com_ui_channels_slack_bot_search')}
                            ariaLabel={localize('com_ui_channels_slack_bot')}
                            setValue={setWorkspaceId}
                            items={availableWorkspaces.map((workspace) => ({
                              value: workspace.workspaceId,
                              label: `${botName(workspace)} · ${workspace.teamName} (${workspace.appId})`,
                            }))}
                            renderOption={(item) => {
                              const workspace = availableWorkspaces.find(
                                (entry) => entry.workspaceId === item.value,
                              );
                              if (!workspace) return item.label;
                              return (
                                <span className="flex min-w-0 flex-col">
                                  <span className="truncate">{botName(workspace)}</span>
                                  <span className="text-text-secondary truncate text-xs">
                                    {workspace.teamName} · {workspace.appId}
                                  </span>
                                </span>
                              );
                            }}
                            variant="field"
                            isCollapsed={false}
                            showCarat
                            disabled={create.isLoading}
                            onOpenChange={setBotPickerOpen}
                            optionHeight={52}
                            popoverMaxHeight={300}
                            portalElement={contentElement}
                          />
                        )}
                      </div>
                    )}
                    {directory && !useWorkspace && (
                      <div className="space-y-2">
                        <Label variant="field" id={`${id}-mode`}>
                          {localize('com_ui_channel_link_mode')}
                        </Label>
                        <ChoiceCards
                          options={modeOptions(localize)}
                          value={credentialMode}
                          onChange={(value) =>
                            setCredentialMode(value as AgentChannel['credentialMode'])
                          }
                          disabled={create.isLoading}
                          aria-labelledby={`${id}-mode`}
                        />
                      </div>
                    )}
                    {directory && (
                      <ThreadContextField
                        value={threadContext}
                        onChange={setThreadContext}
                        disabled={create.isLoading}
                      />
                    )}
                  </div>
                  <OGDialogFooter>
                    <Button
                      type="button"
                      variant="outline"
                      disabled={create.isLoading}
                      onClick={() => setDialog(null)}
                    >
                      {localize('com_ui_cancel')}
                    </Button>
                    <Button
                      type="button"
                      variant="submit"
                      disabled={
                        create.isLoading ||
                        !directory ||
                        workspaces.isFetchingNextPage ||
                        !connections ||
                        (useWorkspace &&
                          !availableWorkspaces.some(
                            (workspace) => workspace.workspaceId === workspaceId,
                          ))
                      }
                      onClick={() => create.mutate()}
                    >
                      {localize('com_ui_continue')}
                    </Button>
                  </OGDialogFooter>
                </>
              )}
              {selected &&
                selected.createdBy === userId &&
                agentId &&
                (selected.workspaceId ? (
                  <WorkspaceChannel
                    key={selected.channelId}
                    agentId={agentId}
                    initialSetup={newWorkspaceConnection === selected.channelId}
                    channel={selected}
                    userId={userId}
                    tenantId={tenantId}
                    verify={() => verify(selected)}
                    onClose={() =>
                      setDialog((current) => (current === selected.channelId ? null : current))
                    }
                  />
                ) : (
                  <Channel
                    key={selected.channelId}
                    agentId={agentId}
                    channel={selected}
                    userId={userId}
                    tenantId={tenantId}
                    isAdmin={isAdmin}
                    verify={() => verify(selected)}
                    onClose={() =>
                      setDialog((current) => (current === selected.channelId ? null : current))
                    }
                  />
                ))}
              {dialog !== 'add' && dialog !== 'discord' && !selected && (
                <p role="status">{localize('com_ui_channels_loading')}</p>
              )}
            </div>
          </div>
        </OGDialogContent>
      </OGDialog>
    </section>
  );
}

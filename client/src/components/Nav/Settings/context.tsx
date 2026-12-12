import { useEffect, useMemo } from 'react';
import { useRecoilValue } from 'recoil';
import { useAtomValue, useSetAtom } from 'jotai';
import {
  AgentCapabilities,
  Permissions,
  PermissionTypes,
  isTwoFactorPolicyProvider,
} from 'librechat-data-provider';
import type { SettingsContextValue } from './types';
import { useGetStartupConfig, usePullRequestConnectionStatus } from '~/data-provider';
import { useDiscordApplications } from '~/components/Channels/discord/queries';
import useProviderKeys from '../SettingsTabs/ProviderKeys/useProviderKeys';
import { useHasAccess, useAuthContext, useGetAgentsConfig } from '~/hooks';
import usePersonalizationAccess from '~/hooks/usePersonalizationAccess';
import { eventConnectionsDialogAtom } from '~/components/Events/state';
import { useEventSetupAccess } from '~/data-provider/Events';
import { hasAnalyticsGtmId } from '~/store/analytics';
import { settingsOpenAtom } from '../Settings';
import store from '~/store';

export function useSettingsContext(): SettingsContextValue {
  const { user } = useAuthContext();
  const { data: startupConfig } = useGetStartupConfig();
  const { agentsConfig } = useGetAgentsConfig();
  const discordEnabled =
    agentsConfig?.channels?.enabled === true && agentsConfig.channels.discord?.enabled === true;
  /** Keep management visible while stored applications outlive a disabled integration for cleanup. */
  const { available: discordAvailable, hasApplications: hasDiscordApplications } =
    useDiscordApplications();
  const discordManagement = discordAvailable && (discordEnabled || hasDiscordApplications);
  const pullRequestConnection = usePullRequestConnectionStatus();
  const { hasAnyPersonalizationFeature, hasMemoryOptOut } = usePersonalizationAccess();
  const eventsOn =
    startupConfig?.agentEventsEnabled === true &&
    startupConfig.automationsUnavailable !== 'clustered';
  const eventSetup = useEventSetupAccess(eventsOn);
  const settingsOpen = useAtomValue(settingsOpenAtom);
  const setEventConnectionsDialog = useSetAtom(eventConnectionsDialogAtom);

  useEffect(() => {
    if (!settingsOpen) {
      setEventConnectionsDialog(null);
    }
  }, [settingsOpen, setEventConnectionsDialog]);

  const hasRemoteAgents = useHasAccess({
    permissionType: PermissionTypes.REMOTE_AGENTS,
    permission: Permissions.USE,
  });
  const hasMultiConvo = useHasAccess({
    permissionType: PermissionTypes.MULTI_CONVO,
    permission: Permissions.USE,
  });
  const hasPrompts = useHasAccess({
    permissionType: PermissionTypes.PROMPTS,
    permission: Permissions.USE,
  });
  const canUseMemories = useHasAccess({
    permissionType: PermissionTypes.MEMORIES,
    permission: Permissions.USE,
  });
  const canReadMemories = useHasAccess({
    permissionType: PermissionTypes.MEMORIES,
    permission: Permissions.READ,
  });
  const hasMemoryAccess = canUseMemories === true && canReadMemories === true;

  const balanceEnabled = startupConfig?.balance?.enabled === true;
  const langfuseConnectionAccess = startupConfig?.langfuseConnectionAccess === true;
  const langfusePromptSyncAccess = startupConfig?.langfusePromptSyncAccess === true;
  const adminPanelURL = startupConfig?.adminPanelURL ?? '';
  const isLocalProvider = user?.provider === 'local';
  const emailEnabled = startupConfig?.emailEnabled === true;
  const allowNameChange = startupConfig?.allowNameChange === true;
  const allowEmailChange = startupConfig?.allowEmailChange === true;
  const passkeyLoginEnabled = startupConfig?.passkeyLoginEnabled === true;
  const hasEventConnections =
    eventsOn &&
    (eventSetup.isError ||
      (eventSetup.errorUpdatedAt ?? 0) > (eventSetup.dataUpdatedAt ?? 0) ||
      eventSetup.data?.read === true ||
      eventSetup.data?.manage === true ||
      eventSetup.data?.use === true);
  /** Also while a stored grant outlives its app, so it can still be disconnected. */
  const hasPullRequestConnect =
    pullRequestConnection?.connected === true ||
    (startupConfig?.pullRequestsConnect != null && pullRequestConnection?.configured !== false);
  const twoFactorPolicyProvider = user != null && isTwoFactorPolicyProvider(user.provider);
  const twoFactorEnabled = user?.twoFactorEnabled === true;
  const allowAccountDeletion = startupConfig?.allowAccountDeletion !== false;
  const aboutEnabled = startupConfig?.interface?.buildInfo !== false;
  /* Offered only once the deployment has answered, so an operator's opt-out never flashes the row. */
  const mascotAllowed = startupConfig != null && startupConfig.interface?.mascot !== false;
  const sessionRailAutoOpenAllowed =
    startupConfig != null &&
    startupConfig.interface?.sessionRail !== false &&
    startupConfig.interface?.sessionRailAutoOpen !== false;
  /* Offered only once the deployment has answered, matching the capability hook the alerts
     read: before then a toggle could store a preference, or raise the browser's permission
     prompt, for a capability the operator turns off. */
  const replyConfigLoaded = startupConfig != null;
  const replyNotificationsConfig = startupConfig?.interface?.replyNotifications;
  const replyTabBadgeAllowed = replyConfigLoaded && replyNotificationsConfig?.tabBadge !== false;
  const replyNotificationsAllowed =
    replyConfigLoaded && replyNotificationsConfig?.desktop !== false;
  const replyNotificationSoundAllowed =
    replyConfigLoaded && replyNotificationsConfig?.sound !== false;
  /* No toggle when the deployment granted consent for everyone: there is no choice to change. */
  const analyticsConfigured =
    hasAnalyticsGtmId(startupConfig?.analyticsGtmId) &&
    startupConfig?.interface?.analyticsConsent !== false;
  const hasRemoteAgentsBool = hasRemoteAgents === true;
  const hasMultiConvoBool = hasMultiConvo === true;
  const hasPromptsBool = hasPrompts === true;
  const engineSTT = useRecoilValue<string>(store.engineSTT);
  const engineTTS = useRecoilValue<string>(store.engineTTS);
  const providerKeys = useProviderKeys();
  const hasUserProvidedEndpoints =
    providerKeys.length > 0 || !!startupConfig?.archiveFileKeys?.length;
  const hasStatefulCodeSessions =
    agentsConfig?.capabilities.includes(AgentCapabilities.stateful_code_sessions) ?? false;

  return useMemo(
    () => ({
      discordManagement,
      balanceEnabled,
      hasAnyPersonalizationFeature,
      hasMemoryOptOut,
      hasMemoryAccess,
      hasStatefulCodeSessions,
      hasRemoteAgents: hasRemoteAgentsBool,
      hasUserProvidedEndpoints,
      hasMultiConvo: hasMultiConvoBool,
      hasPrompts: hasPromptsBool,
      isLocalProvider,
      emailEnabled,
      allowNameChange,
      allowEmailChange,
      passkeyLoginEnabled,
      hasEventConnections,
      hasPullRequestConnect,
      isTwoFactorPolicyProvider: twoFactorPolicyProvider,
      twoFactorEnabled,
      allowAccountDeletion,
      aboutEnabled,
      mascotAllowed,
      sessionRailAutoOpenAllowed,
      engineSTT,
      engineTTS,
      langfuseConnectionAccess,
      langfusePromptSyncAccess,
      adminPanelURL,
      replyTabBadgeAllowed,
      replyNotificationsAllowed,
      replyNotificationSoundAllowed,
      analyticsConfigured,
    }),
    [
      discordManagement,
      balanceEnabled,
      hasAnyPersonalizationFeature,
      hasMemoryOptOut,
      hasMemoryAccess,
      hasStatefulCodeSessions,
      hasRemoteAgentsBool,
      hasUserProvidedEndpoints,
      hasMultiConvoBool,
      hasPromptsBool,
      isLocalProvider,
      emailEnabled,
      allowNameChange,
      allowEmailChange,
      passkeyLoginEnabled,
      hasEventConnections,
      hasPullRequestConnect,
      twoFactorPolicyProvider,
      twoFactorEnabled,
      allowAccountDeletion,
      aboutEnabled,
      mascotAllowed,
      sessionRailAutoOpenAllowed,
      engineSTT,
      engineTTS,
      langfuseConnectionAccess,
      langfusePromptSyncAccess,
      adminPanelURL,
      replyTabBadgeAllowed,
      replyNotificationsAllowed,
      replyNotificationSoundAllowed,
      analyticsConfigured,
    ],
  );
}

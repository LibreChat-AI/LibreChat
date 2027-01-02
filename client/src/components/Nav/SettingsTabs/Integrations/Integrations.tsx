import { useEffect, useId, useRef, useState } from 'react';
import { useAtom } from 'jotai';
import { Plug, Webhook, ExternalLink } from 'lucide-react';
import { AgentCapabilities } from 'librechat-data-provider';
import {
  Button,
  EmptyState,
  ErrorCard,
  Chip,
  GithubIcon,
  OGDialog,
  OGDialogContent,
  OGDialogHeader,
  OGDialogTitle,
  Skeleton,
  ESide,
  InfoHoverCard,
  labelVariants,
} from '@librechat/client';
import type { ComponentType, ReactNode } from 'react';
import type { IntegrationDialog } from '~/components/Events/state';
import type { ConnectionCheck } from './LangfuseConnection';
import {
  useEventSources,
  useEventDeadLetters,
  useEventSetupAccess,
  useEventSetupConnections,
} from '~/data-provider/Events';
import {
  useGetLangfuseConnectionQuery,
  useGetStartupConfig,
  usePullRequestConnectionQuery,
} from '~/data-provider';
import ConnectedAccounts, {
  focusLost,
  PROVIDERS,
} from '~/components/Nav/Settings/ConnectedAccounts';
import {
  useDiscordApplications,
  useDiscordServerless,
} from '~/components/Channels/discord/queries';
import { signInUse, accountName, signInErrorText, useIntegrationSignIn } from './Accounts';
import { useAuthContext, useClockFormat, useGetAgentsConfig, useLocalize } from '~/hooks';
import LangfuseConnection, { LangfuseTile, getListStatus } from './LangfuseConnection';
import { joinFailures, retryAction, useQueryFailure } from '~/hooks/useLoadFailure';
import { useSlackWorkspaces } from '~/components/Channels/useSlackWorkspaces';
import { useBackgroundSignInQuery } from '~/data-provider/BackgroundSignIn';
import BackgroundSignIn from '~/components/Nav/Settings/BackgroundSignIn';
import { eventConnectionsDialogAtom } from '~/components/Events/state';
import { useLinksSummary } from '~/components/Channels/links/queries';
import DiscordSettings from '~/components/Channels/discord/Settings';
import { useIntegrationsQuery } from '~/data-provider/Integrations';
import Providers from '~/components/Channels/links/Providers';
import { ProviderIcon } from '~/components/Events/Provider';
import Workspaces from '~/components/Channels/Workspaces';
import SettingsRow from '~/components/Nav/Settings/Row';
import Letters from '~/components/Events/Letters';
import { setups } from './setups';
import Webhooks from './Webhooks';
import Detail from './Detail';
import { cn } from '~/utils';

type Key =
  | IntegrationDialog
  | 'gitlab'
  | 'bitbucket'
  | 'slack'
  | 'discord'
  | 'account'
  | 'backgroundSignIn'
  | 'langfuse'
  | 'links';

interface Entry {
  key: Key;
  name: string;
  icon: ReactNode;
  detail?: string;
  connected: boolean;
  /** A warning beside the action: something connected that does not work as it is. */
  attention?: string;
  /** A row that brings its own markup and dialog. */
  row?: ReactNode;
}

const markClass = 'size-5';

function Mark({ Icon }: { Icon: ComponentType<{ className?: string }> }) {
  return <Icon className={markClass} />;
}

/**
 * Settings > Integrations: every provider the deployment offers, connected ones first, each
 * opening its own dialog. Reads today's endpoints only; each dialog holds today's rows.
 */
export default function Integrations() {
  const localize = useLocalize();
  const id = useId();
  const hour12 = useClockFormat();
  const { user } = useAuthContext();
  const { data: startupConfig } = useGetStartupConfig();
  const { agentsConfig, endpointsConfig } = useGetAgentsConfig();
  const showLangfuse =
    startupConfig?.langfuseConnectionAccess === true ||
    startupConfig?.langfusePromptSyncAccess === true;
  const {
    data: langfuse,
    isInitialLoading: loadingLangfuse,
    isError: failedLangfuse,
  } = useGetLangfuseConnectionQuery(showLangfuse);
  const showConnection =
    startupConfig?.langfuseConnectionAccess === true && langfuse?.connectionAvailable !== false;
  const [check, setCheck] = useState<ConnectionCheck>();
  const eventsOn =
    startupConfig?.agentEventsEnabled === true &&
    startupConfig.automationsUnavailable !== 'clustered';
  const access = useEventSetupAccess(eventsOn);
  const canList =
    eventsOn &&
    access.data != null &&
    (access.data.read === true || access.data.manage === true || access.data.use === true);
  const list = useEventSetupConnections(canList);
  const sources = useEventSources(canList);
  /**
   * The first page Letters reads itself; failed deliveries show once there are some, or when
   * they could not be read, so Letters can say so and offer Retry.
   */
  const letters = useEventDeadLetters({ limit: 10, offset: 0 }, access.data?.read === true);
  const pull = usePullRequestConnectionQuery({ naming: true });
  const integrations = useIntegrationsQuery(user != null);
  const principalKey = user ? JSON.stringify([user.tenantId ?? '_', user.id]) : '';
  const links = useLinksSummary(principalKey);
  const slack = useSlackWorkspaces(principalKey, user != null);
  const discord = useDiscordApplications();
  const serverless = useDiscordServerless(
    discord.principal,
    discord.available && discord.hasApplications,
  );
  const signIn = useBackgroundSignInQuery(user?.provider === 'openid');
  const [request, setRequest] = useAtom(eventConnectionsDialogAtom);
  const [open, setOpen] = useState<Key | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const langfuseRef = useRef<HTMLDivElement>(null);
  const triggers = useRef(new Map<Key, HTMLButtonElement | null>());

  const connections = list.data?.connections ?? [];
  const named = (provider: 'github' | 'linear') =>
    connections.filter((one) => one.provider === provider);
  const suspended = (provider: 'github' | 'linear') =>
    named(provider).some((one) => one.status !== 'active');
  const names = (provider: 'github' | 'linear') =>
    named(provider)
      .map((one) => one.name ?? one.account.name)
      .join(', ') || undefined;
  const attention = (provider: 'github' | 'linear') =>
    suspended(provider) ? localize('com_ui_integrations_paused') : undefined;

  /** A grant whose app is gone stays listed, so it can still be removed. */
  const pullShown =
    pull.data?.connected === true ||
    (startupConfig?.pullRequestsConnect != null && pull.data?.configured !== false);
  const pullProvider = pull.data?.provider ?? startupConfig?.pullRequestsConnect;
  /** A sign-in the provider ended is still the user's to reconnect, so it stays with the rest. */
  const pullExpired = pull.data?.expired === true;
  const pullConnected = pull.data?.connected === true || pullExpired;
  const pullName = pull.data?.account?.login ?? pull.data?.account?.name;
  const pullAttention = pullExpired
    ? localize('com_ui_integrations_account_reconnect_needed')
    : undefined;

  /** The caller's own GitHub accounts, and whether they can sign in to add one. */
  const githubAccounts = (integrations.data?.accounts ?? []).filter(
    (one) => one.provider === 'github',
  );
  const signsIn =
    integrations.data?.providers.some(
      (one) =>
        one.provider === 'github' &&
        one.features.some((f) => f === 'pulls' || (f === 'events' && list.data?.tokens === true)),
    ) === true;
  const reconnect = useIntegrationSignIn();
  const expired = githubAccounts.filter(
    (one) =>
      !one.disconnecting &&
      !one.disconnectFailed &&
      (one.status === 'expired' || one.status === 'reconnect') &&
      one.reason !== 'host_changed',
  );
  const recovered = githubAccounts.some(
    (one) => one.id === reconnect.target && one.status === 'active',
  );
  const clearError = reconnect.clear;
  useEffect(() => {
    if (recovered && reconnect.error) clearError();
  }, [recovered, reconnect.error, clearError]);
  const repair = expired.length === 1 ? expired[0] : undefined;
  const again =
    integrations.data?.providers
      .find((one) => one.provider === 'github')
      ?.features.filter(
        (feature) =>
          repair?.features[feature] &&
          (feature === 'pulls' || (feature === 'events' && canList && list.data?.tokens)),
      ) ?? [];
  const githubNames =
    Array.from(
      new Set([
        ...(pullProvider === 'github' && pullName != null ? [pullName] : []),
        ...githubAccounts.map(accountName),
        ...named('github').map((one) => one.name ?? one.account.name),
      ]),
    ).join(', ') || undefined;
  const sharedOnly =
    named('github').length > 0 &&
    githubAccounts.length === 0 &&
    !integrations.isError &&
    integrations.data != null &&
    !pull.isError &&
    (pullProvider !== 'github' || (pull.data != null && !pullConnected));
  const canConnect = signsIn || (pullShown && pullProvider === 'github');
  const githubGrant = pullProvider === 'github' && pull.data?.connected === true;
  const eventsHere = canList && list.data?.tokens === true;
  const { used } = signInUse(
    (integrations.data?.providers.find((one) => one.provider === 'github')?.features ?? []).filter(
      (one) => one !== 'events' || eventsHere,
    ),
    githubAccounts,
    pullProvider === 'github' && pullShown && pull.data?.configured !== false,
  );
  /** The person's own sign-in is all there is, and this server does nothing with it now. */
  const idle =
    integrations.data != null &&
    !access.isInitialLoading &&
    !(canList && list.isLoading) &&
    !used &&
    (githubGrant || githubAccounts.length > 0) &&
    named('github').every((one) => githubAccounts.some((acct) => acct.id === one.integration));
  const githubAttention =
    (githubAccounts.some((one) => one.disconnecting)
      ? localize('com_ui_pr_account_disconnecting')
      : undefined) ??
    (idle ? localize('com_ui_pr_account_not_in_use') : undefined) ??
    attention('github') ??
    (signsIn && githubAccounts.some((one) => !one.disconnectFailed && one.status !== 'active')
      ? localize('com_ui_integrations_account_reconnect_needed')
      : undefined) ??
    (pullProvider === 'github' ? pullAttention : undefined);

  /** GitHub is listed only when a token, an app install or an existing connection can fill it. */
  const githubOffered =
    named('github').length > 0 ||
    list.data?.tokens === true ||
    (access.data?.manage === true &&
      setups(list.data).some((setup) => setup.provider === 'github' && setup.configured));

  const setupGitHub =
    access.data?.manage &&
    eventsHere &&
    !canConnect &&
    integrations.isSuccess &&
    !setups(list.data).some((setup) => setup.provider === 'github' && setup.configured);
  const entries: Entry[] = [];
  if (signIn.data?.enabled === true) {
    entries.push({
      key: 'backgroundSignIn',
      name: localize('com_ui_background_sign_in'),
      icon: null,
      connected: signIn.data.connected,
      row: <BackgroundSignIn />,
    });
  }
  if (
    (canList && githubOffered) ||
    (pullShown && pullProvider === 'github') ||
    signsIn ||
    integrations.data?.cleanupFailed ||
    githubAccounts.length > 0
  ) {
    entries.push({
      key: 'github',
      name: localize('com_ui_pr_provider_github'),
      icon: <Mark Icon={GithubIcon} />,
      detail: sharedOnly ? localize('com_ui_integrations_github_shared') : githubNames,
      connected:
        named('github').length > 0 ||
        githubAccounts.length > 0 ||
        (pullProvider === 'github' && pullConnected),
      attention: githubAttention,
    });
  }
  if (pullShown && (pullProvider === 'gitlab' || pullProvider === 'bitbucket')) {
    const { Icon, name } = PROVIDERS[pullProvider];
    entries.push({
      key: pullProvider,
      name: localize(name),
      icon: <Mark Icon={Icon} />,
      detail: pullName,
      connected: pullConnected,
      attention: pullAttention,
    });
  }
  /** A pull request grant whose app is gone names no provider; its own row still removes it. */
  if (pull.data?.connected === true && pullProvider == null) {
    entries.push({
      key: 'account',
      name: '',
      icon: null,
      connected: true,
      row: <ConnectedAccounts />,
    });
  }
  const linearOffered =
    (access.data?.manage === true &&
      setups(list.data).some((setup) => setup.provider === 'linear' && setup.configured)) ||
    named('linear').length > 0;
  if (canList && linearOffered) {
    entries.push({
      key: 'linear',
      name: localize('com_ui_events_provider_linear'),
      icon: <ProviderIcon provider="linear" className={markClass} />,
      detail: names('linear'),
      connected: named('linear').length > 0,
      attention: attention('linear'),
    });
  }
  const slackFirst = slack.data?.pages[0];
  const workspaces = slack.data?.pages.flatMap((page) => page.workspaces) ?? [];
  /** A failed read stays listed: the Slack row shows the error and its own Retry. It stays while
   *  the list is read again too, or opening its dialog would take both away. */
  const failedSlack = slack.isError || (slackFirst == null && slack.errorUpdatedAt > 0);
  /* A member with no workspace has nothing to set up, so no row leads them to it. */
  const offersSlack =
    slackFirst?.configured === true && (slackFirst.canManage || slack.hasNextPage === true);
  const showSlack = user != null && (failedSlack || offersSlack || workspaces.length > 0);
  const hasSlackLinks = links.data?.providers.some((row) => row.provider === 'slack');
  const hasDiscordLinks = links.data?.providers.some((row) => row.provider === 'discord');
  if (showSlack && !links.isInitialLoading && !hasSlackLinks) {
    entries.push({
      key: 'slack',
      name: localize('com_ui_slack_workspaces_title'),
      icon: null,
      connected: workspaces.some((one) => one.status === 'active'),
      row: <Workspaces />,
    });
  }
  if (showLangfuse) {
    const state = getListStatus(langfuse, check, loadingLangfuse, failedLangfuse);
    entries.push({
      key: 'langfuse',
      name: localize('com_ui_settings_section_langfuse'),
      icon: <LangfuseTile state={showConnection ? state : undefined} announce />,
      detail:
        startupConfig?.langfuseConnectionAccess && langfuse?.configured
          ? localize(
              langfuse.enabled ? 'com_ui_langfuse_tracing_on' : 'com_ui_langfuse_tracing_off',
              { 0: langfuse.destination ?? '' },
            )
          : undefined,
      connected:
        (startupConfig?.langfuseConnectionAccess === true && langfuse?.configured === true) ||
        langfuse?.promptSync?.enabled === true,
    });
  }
  const discordEnabled =
    agentsConfig?.channels?.enabled === true && agentsConfig.channels.discord?.enabled === true;
  /** A failed read stays listed too: the Discord row shows the error and its own Retry. */
  const showDiscord = discord.available && (discordEnabled || discord.mayHaveApplications);
  const accounts = user != null && (
    <Providers
      key={principalKey}
      principalKey={principalKey}
      summary={links}
      slack={showSlack && <Workspaces hint="row" />}
      discord={showDiscord && <DiscordSettings hint="row" />}
    />
  );
  if (hasSlackLinks || hasDiscordLinks) {
    entries.push({
      key: 'links',
      name: localize('com_ui_channel_link_personal'),
      icon: null,
      connected: true,
      row: accounts,
    });
  }
  if (showDiscord && !links.isInitialLoading && !hasDiscordLinks) {
    entries.push({
      key: 'discord',
      name: localize('com_ui_discord_name'),
      icon: null,
      connected: discord.hasApplications && !serverless,
      row: <DiscordSettings />,
    });
  }
  const sourceCount = sources.data?.sources.length ?? 0;
  if (canList) {
    entries.push({
      key: 'webhook',
      name: localize('com_ui_events_provider_webhooks'),
      icon: <Webhook className={markClass} aria-hidden="true" />,
      detail:
        sourceCount > 0
          ? localize('com_ui_integrations_endpoints', { count: sourceCount })
          : undefined,
      connected: sourceCount > 0,
    });
  }

  const loading =
    loadingLangfuse ||
    (user != null && links.isLoading) ||
    startupConfig == null ||
    endpointsConfig == null ||
    access.isInitialLoading ||
    list.isInitialLoading ||
    pull.isInitialLoading ||
    integrations.isInitialLoading ||
    slack.isInitialLoading ||
    discord.query.isInitialLoading;
  const pullFailure = useQueryFailure(pull, principalKey);
  const integrationsFailure = useQueryFailure(integrations, principalKey);
  const accessFailure = useQueryFailure(access, principalKey);
  const listFailure = useQueryFailure(list, principalKey);
  const loadFailure = joinFailures(
    integrationsFailure,
    accessFailure,
    pullFailure,
    canList ? listFailure : null,
  );

  const accountsFailed = integrationsFailure != null;
  const eventsFailed = accessFailure != null || (canList && listFailure != null);
  const pullFailed = pullFailure != null;
  const visible = entries.filter(({ key }) => {
    if (key === 'github') {
      if (
        githubAccounts.length ||
        named('github').length ||
        githubGrant ||
        integrations.data?.cleanupFailed
      )
        return true;
      if (integrations.isInitialLoading || (accountsFailed && !integrations.data)) return false;
      if (signsIn || (canList && githubOffered)) return true;
    }
    if (key === pullProvider && !pull.data && (pullFailed || pull.isInitialLoading)) return false;
    if (key === 'linear') return access.data != null && list.data != null;
    return true;
  });
  const requested = request?.provider;
  const present = visible.some((entry) => entry.key === requested);
  /** A deep link opens its provider once the list knows it; one the caller cannot see is dropped. */
  useEffect(() => {
    if (request == null) {
      return;
    }
    if (present) {
      setOpen(request.provider ?? null);
      setRequest(null);
    } else if (!loading) {
      setRequest(null);
    }
  }, [request, present, loading, setRequest]);

  const connected = visible
    .filter((entry) => entry.connected)
    .sort((a, b) => Number(b.attention != null) - Number(a.attention != null));
  const available = visible.filter((entry) => !entry.connected);

  const row = (entry: Entry) => {
    if (entry.row != null) {
      return <div key={entry.key}>{entry.row}</div>;
    }
    const titleId = `${id}-${entry.key}`;
    const connect =
      entry.key === 'github' && setupGitHub ? 'com_ui_slack_setup' : 'com_ui_pr_account_connect';
    return (
      <SettingsRow
        key={entry.key}
        id={titleId}
        heading="h4"
        label={entry.name}
        description={
          entry.key === 'github' && repair && again.length
            ? localize('com_ui_github_signed_out', { 0: accountName(repair) })
            : entry.detail
        }
        icon={
          entry.key === 'langfuse' ? (
            entry.icon
          ) : (
            <span
              className="border-border-light bg-surface-secondary text-text-primary flex size-10 shrink-0 items-center justify-center rounded-lg border"
              aria-hidden="true"
            >
              {entry.icon}
            </span>
          )
        }
      >
        {entry.key === 'github' && repair && again.length ? (
          <Button
            variant="submit"
            disabled={reconnect.busy}
            onClick={() => reconnect.start(again, repair.id)}
          >
            {localize('com_ui_integrations_account_reconnect')}
            <ExternalLink className="size-4" aria-hidden />
          </Button>
        ) : (
          entry.attention != null && <Chip tone="warning">{entry.attention}</Chip>
        )}
        <Button
          ref={(node) => triggers.current.set(entry.key, node)}
          type="button"
          variant="outline"
          aria-describedby={titleId}
          aria-haspopup="dialog"
          data-testid={`integration-${entry.key}`}
          onClick={() => setOpen(entry.key)}
        >
          {localize(entry.connected || entry.key === 'webhook' ? 'com_ui_manage' : connect)}
        </Button>
      </SettingsRow>
    );
  };

  /**
   * Both groups are keyed children of one parent, so a row that moves between them (Slack once a
   * workspace connects) keeps its state and open dialogs instead of mounting anew.
   */
  const group = (key: string, label: string, items: Entry[], after = false) =>
    items.length === 0
      ? []
      : [
          <h3
            key={`heading-${key}`}
            className={cn(labelVariants({ variant: 'section' }), after && 'mt-3')}
          >
            {label}
          </h3>,
          ...items.map(row),
        ];

  const triggerRef = { current: open != null ? (triggers.current.get(open) ?? null) : null };
  const close = (next: boolean) => {
    if (!next) {
      setOpen(null);
    }
  };
  const openMissing = open != null && !entries.some((entry) => entry.key === open);
  useEffect(() => {
    if (openMissing) setOpen(null);
  }, [openMissing]);
  const prevOpen = useRef<Key | null>(null);
  useEffect(() => {
    const previous = prevOpen.current;
    prevOpen.current = open;
    if (previous == null || open != null) return;
    if (triggers.current.get(previous)?.isConnected) return;
    const fallback =
      containerRef.current?.closest<HTMLElement>('[role="tabpanel"], [role="dialog"]') ??
      containerRef.current;
    setTimeout(() => {
      if (focusLost(fallback)) fallback?.focus();
    }, 0);
  }, [open]);

  /** Keep the retry action alongside any usable results. */
  const linkStatus = !hasSlackLinks && !hasDiscordLinks && accounts;
  const failure =
    ([accountsFailed, eventsFailed, pullFailed].filter(Boolean).length > 1 &&
      'com_ui_events_connections_error') ||
    (accountsFailed && 'com_ui_integrations_accounts_error') ||
    (eventsFailed && 'com_ui_events_connections_error') ||
    (pullFailed && 'com_ui_pr_account_status_error');
  const failed = loadFailure && failure && (
    <div className="@container">
      {' '}
      <ErrorCard
        className="@max-[12rem]:flex-wrap @max-[12rem]:[&_button]:ms-auto @max-[12rem]:[&>div]:-mx-2 @max-[12rem]:[&>div]:basis-full"
        message={localize(failure)}
        manualRetryFailed={loadFailure.manualRetryFailed}
        action={retryAction(loadFailure, localize('com_ui_retry'))}
      />
    </div>
  );

  /** Failed deliveries stay reachable even when no provider is listed. */
  const deliveries = access.data?.read === true &&
    (letters.isError || (letters.data?.total ?? 0) > 0) && (
      <div className="mt-3">
        <Letters access={access.data} hour12={hour12} />
      </div>
    );

  if (visible.length === 0 && open == null) {
    return (
      <div ref={containerRef} tabIndex={-1} className="flex flex-col gap-4 focus:outline-hidden">
        {linkStatus}
        {failed ||
          (loading ? (
            <div role="status" className="space-y-2">
              <span className="sr-only">{localize('com_ui_loading')}</span>
              {[0, 1, 2].map((row) => (
                <Skeleton key={row} className="h-11 w-full rounded-lg" />
              ))}
            </div>
          ) : (
            <EmptyState icon={Plug} title={localize('com_ui_integrations_empty')} />
          ))}
        {deliveries}
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      tabIndex={-1}
      className="flex flex-col gap-4 focus:outline-hidden max-md:pe-1"
    >
      {linkStatus}
      {failed}
      {reconnect.error && (
        <ErrorCard
          message={signInErrorText(
            localize,
            reconnect.error,
            githubAccounts.find((one) => one.id === reconnect.target),
          )}
        />
      )}
      {[
        ...group('connected', localize('com_ui_integrations_connected'), connected),
        ...group(
          'available',
          localize('com_ui_integrations_available'),
          available,
          connected.length > 0,
        ),
      ]}
      {deliveries}
      {entries.map(({ key }) =>
        key === 'github' || key === 'linear' || key === 'gitlab' || key === 'bitbucket' ? (
          <Detail
            key={key}
            open={open === key}
            provider={key}
            access={canList ? access.data : undefined}
            pull={pullShown && pullProvider === key}
            follows={
              key === 'github' &&
              access.data?.use === true &&
              agentsConfig?.capabilities?.includes(AgentCapabilities.subscribe) === true
            }
            onOpenChange={close}
            triggerRef={triggerRef}
          />
        ) : null,
      )}
      {showLangfuse && (
        <OGDialog open={open === 'langfuse'} onOpenChange={close} triggerRef={triggerRef}>
          <OGDialogContent
            ref={langfuseRef}
            onOpenAutoFocus={(event) => {
              event.preventDefault();
              langfuseRef.current?.focus();
            }}
            className="w-11/12 max-w-xl"
            aria-describedby={undefined}
          >
            <LangfuseConnection
              onCheck={setCheck}
              renderHeader={(state) => (
                <OGDialogHeader>
                  <div className="flex items-center gap-2 pe-10">
                    <LangfuseTile state={showConnection ? state : undefined} />
                    <OGDialogTitle>{localize('com_ui_settings_section_langfuse')}</OGDialogTitle>
                    {showConnection && (
                      <InfoHoverCard
                        side={ESide.Bottom}
                        icon="info"
                        text={localize('com_ui_langfuse_beta_info')}
                      />
                    )}
                  </div>
                </OGDialogHeader>
              )}
            />
          </OGDialogContent>
        </OGDialog>
      )}
      {canList && access.data != null && (
        <Webhooks
          viewerId={user?.id}
          open={open === 'webhook'}
          access={access.data}
          onOpenChange={close}
          triggerRef={triggerRef}
        />
      )}
    </div>
  );
}

import { useEffect, useId, useRef, useState } from 'react';
import { useAtom } from 'jotai';
import { Webhook } from 'lucide-react';
import { Alert, Button, Chip, GithubIcon } from '@librechat/client';
import type { ComponentType, ReactNode } from 'react';
import type { IntegrationDialog } from '~/components/Events/state';
import {
  useEventSources,
  useEventDeadLetters,
  useEventSetupAccess,
  useEventSetupConnections,
} from '~/data-provider/Events';
import ConnectedAccounts, { PROVIDERS } from '~/components/Nav/Settings/ConnectedAccounts';
import { useAuthContext, useClockFormat, useGetAgentsConfig, useLocalize } from '~/hooks';
import { useGetStartupConfig, usePullRequestConnectionQuery } from '~/data-provider';
import { useDiscordApplications } from '~/components/Channels/discord/queries';
import { useSlackWorkspaces } from '~/components/Channels/useSlackWorkspaces';
import { useBackgroundSignInQuery } from '~/data-provider/BackgroundSignIn';
import BackgroundSignIn from '~/components/Nav/Settings/BackgroundSignIn';
import { eventConnectionsDialogAtom } from '~/components/Events/state';
import DiscordSettings from '~/components/Channels/discord/Settings';
import { ProviderIcon } from '~/components/Events/Provider';
import Workspaces from '~/components/Channels/Workspaces';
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
  | 'backgroundSignIn';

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
  const pull = usePullRequestConnectionQuery();
  const principalKey = user ? JSON.stringify([user.tenantId ?? '_', user.id]) : '';
  const slack = useSlackWorkspaces(principalKey, user != null);
  const discord = useDiscordApplications();
  const signIn = useBackgroundSignInQuery(user?.provider === 'openid');
  const [request, setRequest] = useAtom(eventConnectionsDialogAtom);
  const [open, setOpen] = useState<Key | null>(null);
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
    suspended(provider) ? localize('com_ui_events_connection_suspended') : undefined;

  /** A grant whose app is gone stays listed, so it can still be removed. */
  const pullShown =
    pull.data?.connected === true ||
    (startupConfig?.pullRequestsConnect != null && pull.data?.configured !== false);
  const pullProvider = pull.data?.provider ?? startupConfig?.pullRequestsConnect;
  const pullConnected = pull.data?.connected === true;

  /** GitHub is listed only when a token, an app install or an existing connection can fill it. */
  const githubOffered =
    named('github').length > 0 ||
    list.data?.tokens === true ||
    (access.data?.manage === true &&
      setups(list.data).some((setup) => setup.provider === 'github' && setup.configured));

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
  if ((canList && githubOffered) || (pullShown && pullProvider === 'github')) {
    entries.push({
      key: 'github',
      name: localize('com_ui_pr_provider_github'),
      icon: <Mark Icon={GithubIcon} />,
      detail: names('github'),
      connected: named('github').length > 0 || (pullProvider === 'github' && pullConnected),
      attention: attention('github'),
    });
  }
  if (pullShown && (pullProvider === 'gitlab' || pullProvider === 'bitbucket')) {
    const { Icon, name } = PROVIDERS[pullProvider];
    entries.push({
      key: pullProvider,
      name: localize(name),
      icon: <Mark Icon={Icon} />,
      connected: pullConnected,
    });
  }
  /** A pull request grant whose app is gone names no provider; its own row still removes it. */
  if (pullConnected && pullProvider == null) {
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
  /** A failed read stays listed: the Slack row shows the error and its own Retry. */
  if (user != null && (slack.isError || slackFirst?.configured === true || workspaces.length > 0)) {
    entries.push({
      key: 'slack',
      name: localize('com_ui_slack_workspaces_title'),
      icon: null,
      connected: workspaces.some((one) => one.status === 'active'),
      row: <Workspaces />,
    });
  }
  const discordEnabled =
    agentsConfig?.channels?.enabled === true && agentsConfig.channels.discord?.enabled === true;
  /** A failed read stays listed too: the Discord row shows the error and its own Retry. */
  if (discord.available && (discordEnabled || discord.mayHaveApplications)) {
    entries.push({
      key: 'discord',
      name: localize('com_ui_discord_name'),
      icon: null,
      connected: discord.hasApplications,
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
    startupConfig == null ||
    endpointsConfig == null ||
    access.isInitialLoading ||
    list.isInitialLoading ||
    pull.isInitialLoading ||
    slack.isInitialLoading ||
    discord.query.isInitialLoading;
  const requested = request?.provider;
  const present = entries.some((entry) => entry.key === requested);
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

  const connected = entries
    .filter((entry) => entry.connected)
    .sort((a, b) => Number(b.attention != null) - Number(a.attention != null));
  const available = entries.filter((entry) => !entry.connected);

  const row = (entry: Entry) => {
    if (entry.row != null) {
      return <div key={entry.key}>{entry.row}</div>;
    }
    const titleId = `${id}-${entry.key}`;
    return (
      <div key={entry.key} className="flex items-center gap-3">
        <span
          className="border-border-light bg-surface-secondary text-text-primary flex size-10 shrink-0 items-center justify-center rounded-lg border"
          aria-hidden="true"
        >
          {entry.icon}
        </span>
        <div className="min-w-0 flex-1">
          <h4 id={titleId} className="text-text-primary text-sm font-medium">
            {entry.name}
          </h4>
          {entry.detail != null && (
            <p className="text-text-secondary mt-0.5 truncate text-xs">{entry.detail}</p>
          )}
        </div>
        {entry.attention != null && <Chip tone="warning">{entry.attention}</Chip>}
        <Button
          ref={(node) => triggers.current.set(entry.key, node)}
          type="button"
          variant="outline"
          aria-describedby={titleId}
          aria-haspopup="dialog"
          data-testid={`integration-${entry.key}`}
          onClick={() => setOpen(entry.key)}
        >
          {localize(
            entry.connected || entry.key === 'webhook'
              ? 'com_ui_manage'
              : 'com_ui_pr_account_connect',
          )}
        </Button>
      </div>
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
            className={cn(
              'text-text-secondary px-1 text-xs font-medium tracking-wide uppercase',
              after && 'mt-3',
            )}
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

  /** A failed read hides what it would list, so it says so and offers to read again. */
  const failed = (access.isError || (canList && list.isError)) && (
    <div className="flex flex-col items-start gap-2">
      <Alert variant="error">{localize('com_ui_events_connections_error')}</Alert>
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={access.isFetching || list.isFetching}
        onClick={() => {
          if (access.isError) {
            void access.refetch();
          }
          if (canList && list.isError) {
            void list.refetch();
          }
        }}
      >
        {localize('com_ui_retry')}
      </Button>
    </div>
  );

  /** Failed deliveries stay reachable even when no provider is listed. */
  const deliveries = access.data?.read === true &&
    (letters.isError || (letters.data?.total ?? 0) > 0) && (
      <div className="mt-3">
        <Letters access={access.data} hour12={hour12} />
      </div>
    );

  if (entries.length === 0) {
    return (
      <div className="flex flex-col gap-4">
        {failed || (
          <p className="text-text-secondary py-8 text-center text-sm">
            {localize(loading ? 'com_ui_loading' : 'com_ui_integrations_empty')}
          </p>
        )}
        {deliveries}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      {failed}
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
            onOpenChange={close}
            triggerRef={triggerRef}
          />
        ) : null,
      )}
      {canList && access.data != null && (
        <Webhooks
          open={open === 'webhook'}
          access={access.data}
          onOpenChange={close}
          triggerRef={triggerRef}
        />
      )}
    </div>
  );
}

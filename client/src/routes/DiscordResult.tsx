import { useEffect } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useInfiniteQuery } from '@tanstack/react-query';
import { Alert, Button, ErrorCard } from '@librechat/client';
import {
  QueryKeys,
  dataService,
  channelSnowflakeSchema,
  buildLoginRedirectUrl,
} from 'librechat-data-provider';
import { announceInstall } from '~/components/Channels/discord/settled';
import { retryAction, useQueryFailure } from '~/hooks/useLoadFailure';
import SetupPage from '~/components/Channels/discord/SetupPage';
import { AuthContextProvider } from '~/hooks/AuthContext';
import { useAuthContext, useLocalize } from '~/hooks';
import { installDestination } from '~/utils/redirect';
import Loading from '~/components/Channels/Loading';

/** A flow ID as the server makes it; anything else on the address counts as none. */
const FLOW_ID = /^[a-f\d]{64}$/;

function Result() {
  const localize = useLocalize();
  const [params] = useSearchParams();
  const { isAuthenticated, isAuthReady, user } = useAuthContext();
  const application = channelSnowflakeSchema.safeParse(params.get('applicationId'));
  const installation = params.get('installationId');
  const search = new URLSearchParams();
  if (application.success) search.set('applicationId', application.data);
  if (installation) search.set('installationId', installation);
  const retry = installDestination('?' + search.toString());
  const connected = params.get('result') === 'connected' && !!retry && !!installation;
  const guildsKey = [
    QueryKeys.discordGuilds,
    JSON.stringify([user?.tenantId ?? null, user?.id]),
  ] as const;
  const guilds = useInfiniteQuery(
    guildsKey,
    ({ pageParam }) => dataService.getDiscordGuilds(pageParam),
    {
      enabled: connected && isAuthenticated && !!user,
      retry: false,
      cacheTime: 0,
      getNextPageParam: (page) => page.next,
    },
  );
  const guildsFailure = useQueryFailure(
    guilds,
    `${user?.id ?? ''}:${installation ?? ''}`,
    guildsKey,
  );
  const guild = guilds.data?.pages
    .flatMap((page) => page.guilds)
    .find(
      (row) =>
        row.installationId === installation &&
        row.applicationId === params.get('applicationId') &&
        row.state === 'active',
    );
  const failure = params.get('error');
  const failureMessages = {
    discord_access_denied: 'com_ui_discord_install_denied',
    discord_forbidden: 'com_ui_discord_install_forbidden',
    discord_invalid_state: 'com_ui_discord_install_expired',
    discord_application_changed: 'com_ui_discord_install_settings',
    discord_not_configured: 'com_ui_discord_install_disabled',
  } as const;
  const message =
    Object.entries(failureMessages).find(([code]) => code === failure)?.[1] ??
    'com_ui_discord_install_incomplete';
  const signedIn = isAuthReady && isAuthenticated;
  let outcome: 'connected' | 'failed' | undefined;
  if (signedIn && !connected) outcome = 'failed';
  else if (signedIn && guild) outcome = 'connected';
  const applicationId = application.success ? application.data : undefined;
  const named = params.get('flowId') ?? '';
  const flowId = FLOW_ID.test(named) ? named : undefined;
  /* The tab that opened Discord says how it ended and closes its connect dialog. */
  useEffect(() => {
    if (!outcome || !applicationId) return;
    announceInstall({
      applicationId,
      flowId,
      ...(outcome === 'failed' ? { failure: message } : {}),
    });
  }, [outcome, applicationId, flowId, message]);
  const afterLogin = new URLSearchParams(retry ? search : undefined);
  /* Signing in first must not lose which flow this page answers. */
  if (flowId && retry) afterLogin.set('flowId', flowId);
  if (connected) afterLogin.set('result', 'connected');
  else if (failure && Object.hasOwn(failureMessages, failure)) afterLogin.set('error', failure);
  return (
    <SetupPage
      title={localize('com_ui_discord_install')}
      actions={
        isAuthReady && isAuthenticated ? (
          <>
            <Button asChild variant="outline">
              <Link to="/c/new">{localize('com_ui_discord_return_chat')}</Link>
            </Button>
            <Button asChild>
              <Link to="/settings/connections">{localize('com_ui_discord_manage_settings')}</Link>
            </Button>
          </>
        ) : (
          <>
            <Button asChild variant="outline">
              <Link to="/c/new">{localize('com_ui_discord_return_chat')}</Link>
            </Button>
            {isAuthReady && (
              <Button asChild>
                <Link
                  to={buildLoginRedirectUrl(
                    '/channels/discord/result',
                    afterLogin.size ? '?' + afterLogin.toString() : '',
                    '',
                  )}
                >
                  {localize('com_auth_login')}
                </Link>
              </Button>
            )}
          </>
        )
      }
    >
      {!isAuthReady && <Loading />}
      {isAuthReady && isAuthenticated && (
        <>
          {!connected && <Alert variant="error">{localize(message)}</Alert>}
          {connected && guilds.isLoading && !guildsFailure && (
            <Loading label="com_ui_discord_checking_servers" />
          )}
          {connected && guildsFailure && (
            <ErrorCard
              message={localize('com_ui_discord_guild_error')}
              manualRetryFailed={guildsFailure.manualRetryFailed}
              action={retryAction(guildsFailure, localize('com_ui_retry'))}
            />
          )}
          {connected && guilds.isSuccess && !guildsFailure && guild && (
            <Alert variant="success" role="status">
              {localize('com_ui_discord_install_verified', { 0: guild.name })}
            </Alert>
          )}
          {connected && guilds.isSuccess && !guildsFailure && !guild && guilds.hasNextPage && (
            <Button
              type="button"
              variant="outline"
              className="self-start"
              disabled={guilds.isFetchingNextPage}
              onClick={() => void guilds.fetchNextPage({ cancelRefetch: false })}
            >
              {localize('com_ui_discord_check_next_servers')}
            </Button>
          )}
          {connected && guilds.isSuccess && !guildsFailure && !guild && !guilds.hasNextPage && (
            <Alert variant="error">{localize('com_ui_discord_install_gone')}</Alert>
          )}
        </>
      )}
    </SetupPage>
  );
}
export default function DiscordResult() {
  return (
    <AuthContextProvider>
      <Result />
    </AuthContextProvider>
  );
}

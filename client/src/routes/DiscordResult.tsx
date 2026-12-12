import { Alert, Button } from '@librechat/client';
import { Link, useSearchParams } from 'react-router-dom';
import { useInfiniteQuery } from '@tanstack/react-query';
import {
  QueryKeys,
  dataService,
  channelSnowflakeSchema,
  buildLoginRedirectUrl,
} from 'librechat-data-provider';
import SetupPage from '~/components/Channels/discord/SetupPage';
import { AuthContextProvider } from '~/hooks/AuthContext';
import { useAuthContext, useLocalize } from '~/hooks';
import { installDestination } from '~/utils/redirect';
import Loading from '~/components/Channels/Loading';
import { ErrorCard } from '~/components/ui';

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
  const guilds = useInfiniteQuery(
    [QueryKeys.discordGuilds, JSON.stringify([user?.tenantId ?? null, user?.id])],
    ({ pageParam }) => dataService.getDiscordGuilds(pageParam),
    {
      enabled: connected && isAuthenticated && !!user,
      retry: false,
      cacheTime: 0,
      getNextPageParam: (page) => page.next,
    },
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
    discord_forbidden: 'com_ui_discord_install_forbidden',
    discord_invalid_state: 'com_ui_discord_install_expired',
    discord_application_changed: 'com_ui_discord_install_settings',
    discord_not_configured: 'com_ui_discord_install_disabled',
  } as const;
  const message =
    Object.entries(failureMessages).find(([code]) => code === failure)?.[1] ??
    'com_ui_discord_install_incomplete';
  const afterLogin = new URLSearchParams(retry ? search : undefined);
  if (connected) afterLogin.set('result', 'connected');
  else if (failure && Object.hasOwn(failureMessages, failure)) afterLogin.set('error', failure);
  const retryable =
    !connected &&
    retry &&
    (message === 'com_ui_discord_install_incomplete' || failure === 'discord_invalid_state');
  return (
    <SetupPage
      title={localize('com_ui_discord_install')}
      actions={
        isAuthReady && isAuthenticated ? (
          <>
            <Button asChild variant="outline">
              {retryable ? (
                <Link to="/settings/connections">{localize('com_ui_discord_manage_settings')}</Link>
              ) : (
                <Link to="/c/new">{localize('com_ui_discord_return_chat')}</Link>
              )}
            </Button>
            <Button asChild>
              {retryable ? (
                <Link to={'/channels/discord/install?' + search.toString()}>
                  {localize('com_ui_retry')}
                </Link>
              ) : (
                <Link to="/settings/connections">{localize('com_ui_discord_manage_settings')}</Link>
              )}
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
          {connected && guilds.isLoading && <Loading label="com_ui_discord_checking_servers" />}
          {connected && guilds.isError && (
            <ErrorCard
              message={localize('com_ui_discord_guild_error')}
              action={{ label: localize('com_ui_retry'), onClick: () => void guilds.refetch() }}
            />
          )}
          {connected && guilds.isSuccess && guild && (
            <Alert variant="success" role="status">
              {localize('com_ui_discord_install_verified', { 0: guild.name })}
            </Alert>
          )}
          {connected && guilds.isSuccess && !guild && guilds.hasNextPage && (
            <Button
              type="button"
              variant="outline"
              className="self-start"
              disabled={guilds.isFetchingNextPage}
              onClick={() => void guilds.fetchNextPage()}
            >
              {localize('com_ui_discord_check_next_servers')}
            </Button>
          )}
          {connected && guilds.isSuccess && !guild && !guilds.hasNextPage && (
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

import { useEffect, useRef } from 'react';
import { useSetAtom } from 'jotai';
import { Alert, Button } from '@librechat/client';
import { Link, useSearchParams } from 'react-router-dom';
import { useInfiniteQuery } from '@tanstack/react-query';
import {
  QueryKeys,
  dataService,
  channelSnowflakeSchema,
  SettingsTabValues,
  buildLoginRedirectUrl,
} from 'librechat-data-provider';
import { openSettingsAtom } from '~/components/Nav/Settings';
import { AuthContextProvider } from '~/hooks/AuthContext';
import { useAuthContext, useLocalize } from '~/hooks';
import { installDestination } from '~/utils/redirect';

function Result() {
  const localize = useLocalize();
  const openSettings = useSetAtom(openSettingsAtom);
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    title.current?.focus();
  }, []);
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
    discord_not_configured: 'com_ui_discord_install_settings',
  } as const;
  const message =
    Object.entries(failureMessages).find(([code]) => code === failure)?.[1] ??
    'com_ui_discord_install_incomplete';
  const afterLogin = new URLSearchParams(retry ? search : undefined);
  if (connected) afterLogin.set('result', 'connected');
  else if (failure && Object.hasOwn(failureMessages, failure)) afterLogin.set('error', failure);
  return (
    <main className="mx-auto flex max-w-xl flex-col items-start gap-4 p-6">
      <h1 ref={title} tabIndex={-1} className="text-xl font-semibold">
        {localize('com_ui_discord_install')}
      </h1>
      {!isAuthReady && <p role="status">{localize('com_ui_loading')}</p>}
      {isAuthReady && !isAuthenticated && (
        <Link
          className="underline"
          to={buildLoginRedirectUrl(
            '/channels/discord/result',
            afterLogin.size ? '?' + afterLogin.toString() : '',
            '',
          )}
        >
          {localize('com_auth_login')}
        </Link>
      )}
      {isAuthReady && isAuthenticated && (
        <>
          {!connected && <Alert variant="error">{localize(message)}</Alert>}
          {connected && guilds.isLoading && <p role="status">{localize('com_ui_loading')}</p>}
          {connected && guilds.isError && (
            <Alert variant="error">
              {localize('com_ui_discord_guild_error')}{' '}
              <Button type="button" variant="link" onClick={() => void guilds.refetch()}>
                {localize('com_ui_retry')}
              </Button>
            </Alert>
          )}
          {connected && guilds.isSuccess && guild && (
            <p role="status">{localize('com_ui_discord_install_verified', { 0: guild.name })}</p>
          )}
          {connected && guilds.isSuccess && !guild && guilds.hasNextPage && (
            <Button
              type="button"
              disabled={guilds.isFetchingNextPage}
              onClick={() => void guilds.fetchNextPage()}
            >
              {localize('com_ui_load_more')}
            </Button>
          )}
          {connected && guilds.isSuccess && !guild && !guilds.hasNextPage && (
            <Alert variant="error">{localize('com_ui_discord_install_gone')}</Alert>
          )}
          <Link
            className="underline"
            to="/c/new"
            onClick={() => openSettings({ tab: SettingsTabValues.ACCOUNT, section: 'connections' })}
          >
            {localize('com_ui_discord_manage_settings')}
          </Link>
          {!connected && retry && (
            <Link className="underline" to={'/channels/discord/install?' + search.toString()}>
              {localize('com_ui_retry')}
            </Link>
          )}
        </>
      )}
      <Link className="underline" to="/c/new">
        {localize('com_ui_discord_return_chat')}
      </Link>
    </main>
  );
}
export default function DiscordResult() {
  return (
    <AuthContextProvider>
      <Result />
    </AuthContextProvider>
  );
}

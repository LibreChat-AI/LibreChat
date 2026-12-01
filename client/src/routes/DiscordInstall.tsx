import axios from 'axios';
import { Alert, Button } from '@librechat/client';
import { useMutation } from '@tanstack/react-query';
import { Navigate, useLocation } from 'react-router-dom';
import {
  dataService,
  MutationKeys,
  buildLoginRedirectUrl,
  channelSnowflakeSchema,
} from 'librechat-data-provider';
import { AuthContextProvider } from '~/hooks/AuthContext';
import { useAuthContext, useLocalize } from '~/hooks';

function Install() {
  const localize = useLocalize();
  const location = useLocation();
  const { isAuthReady, isAuthenticated, logout } = useAuthContext();
  const params = new URLSearchParams(location.search);
  const application = channelSnowflakeSchema.safeParse(params.get('applicationId'));
  const installationId = params.get('installationId') ?? undefined;
  const login = buildLoginRedirectUrl(location.pathname, location.search, '');
  const install = useMutation({
    mutationKey: [MutationKeys.discordGuildInstall],
    mutationFn: dataService.connectDiscordGuild,
    onSuccess: ({ url }) => {
      const target = new URL(url);
      if (target.origin === 'https://discord.com' && target.pathname === '/oauth2/authorize') {
        window.location.assign(target.href);
      }
    },
  });
  if (!isAuthReady) return <p role="status">{localize('com_ui_loading')}</p>;
  if (!isAuthenticated) return <Navigate to={login} replace />;
  if (!application.success)
    return <Alert variant="error">{localize('com_ui_discord_install_error')}</Alert>;
  const reauthenticate =
    axios.isAxiosError(install.error) &&
    install.error.response?.data?.error?.code === 'reauthenticate';
  return (
    <>
      {install.isError && (
        <Alert variant="error">
          {localize(
            reauthenticate ? 'com_ui_discord_install_reauth' : 'com_ui_discord_install_error',
          )}
        </Alert>
      )}
      <Button
        type="button"
        disabled={install.isLoading}
        onClick={() =>
          reauthenticate
            ? logout(login)
            : install.mutate({ applicationId: application.data, installationId })
        }
      >
        {localize(reauthenticate ? 'com_auth_login' : 'com_ui_continue')}
      </Button>
    </>
  );
}

export default function DiscordInstall() {
  const localize = useLocalize();
  return (
    <main className="mx-auto flex max-w-xl flex-col items-start gap-4 p-6">
      <h1 className="text-xl font-semibold">{localize('com_ui_discord_install')}</h1>
      <AuthContextProvider>
        <Install />
      </AuthContextProvider>
    </main>
  );
}

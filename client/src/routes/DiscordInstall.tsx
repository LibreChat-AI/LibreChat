import { useEffect, useRef, useState } from 'react';
import axios from 'axios';
import { Alert, Button } from '@librechat/client';
import { useMutation } from '@tanstack/react-query';
import { Navigate, useLocation, useNavigate } from 'react-router-dom';
import {
  dataService,
  MutationKeys,
  buildLoginRedirectUrl,
  apiBaseUrl,
} from 'librechat-data-provider';
import { installDestination, rememberInstall, takeInstall } from '~/utils/redirect';
import { AuthContextProvider } from '~/hooks/AuthContext';
import { useGetStartupConfig } from '~/data-provider';
import { useAuthContext, useLocalize } from '~/hooks';

function Install() {
  const localize = useLocalize();
  const location = useLocation();
  const navigate = useNavigate();
  const { data: config } = useGetStartupConfig();
  const { isAuthReady, isAuthenticated, user } = useAuthContext();
  const destination = installDestination(location.search);
  const resumed = location.pathname.endsWith('/resume');
  const attempted = useRef(false);
  const deadline = useRef<number>();
  const returning = useRef<{ id: string; tenantId?: string }>();
  const [storageFailed, setStorageFailed] = useState(false);
  const login = buildLoginRedirectUrl(location.pathname, destination ? location.search : '', '');
  const install = useMutation({
    mutationKey: [MutationKeys.discordGuildInstall],
    mutationFn: async (input: Parameters<typeof dataService.connectDiscordGuild>[0]) => {
      const { url } = await dataService.connectDiscordGuild(input);
      const target = new URL(url);
      if (target.origin !== 'https://discord.com' || target.pathname !== '/oauth2/authorize') {
        throw new Error('Invalid Discord authorization URL');
      }
      return target.href;
    },
    onSuccess: (target) => window.location.assign(target),
  });
  const { mutate } = install;
  useEffect(() => {
    if (!resumed || !isAuthReady || !isAuthenticated || !user || attempted.current) return;
    attempted.current = true;
    deadline.current = takeInstall(location.pathname + location.search + location.hash, user);
    if (!deadline.current || !destination) {
      navigate('/c/new', { replace: true });
      return;
    }
    returning.current = { id: user.id, tenantId: user.tenantId };
    mutate({ ...destination.input, returning: returning.current });
  }, [resumed, isAuthReady, isAuthenticated, user, location, destination, navigate, mutate]);
  if (
    resumed &&
    axios.isAxiosError(install.error) &&
    install.error.response?.data?.error?.code === 'identity_changed'
  )
    return <Navigate to="/c/new" replace />;
  if (!isAuthReady) return <p role="status">{localize('com_ui_loading')}</p>;
  if (!isAuthenticated && resumed) return <Navigate to="/c/new" replace />;
  if (!isAuthenticated) return <Navigate to={login} replace />;
  if (resumed && !install.isError) return <p role="status">{localize('com_ui_loading')}</p>;
  if (!destination || storageFailed)
    return <Alert variant="error">{localize('com_ui_discord_install_error')}</Alert>;
  const reauthentication = axios.isAxiosError(install.error) && install.error.response?.data?.error;
  const reauthenticate = reauthentication?.code === 'reauthenticate';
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
        onClick={() => {
          if (deadline.current !== undefined && deadline.current <= Date.now()) {
            navigate('/c/new', { replace: true });
          } else if (!reauthenticate) {
            mutate({ ...destination.input, returning: returning.current });
          } else if (
            user &&
            rememberInstall(
              destination.path,
              returning.current ?? user,
              deadline.current ?? Date.now() + reauthentication.lifetimeMs,
            )
          ) {
            window.location.assign((config?.serverDomain ?? apiBaseUrl()) + '/oauth/openid');
          } else {
            setStorageFailed(true);
          }
        }}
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
      <p>{localize('com_ui_discord_dedicated')}</p>
      <AuthContextProvider>
        <Install />
      </AuthContextProvider>
    </main>
  );
}

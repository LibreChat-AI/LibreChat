import { useEffect, useRef, useState } from 'react';
import axios from 'axios';
import { useSetAtom } from 'jotai';
import { Alert, Button } from '@librechat/client';
import { useMutation } from '@tanstack/react-query';
import { Link, Navigate, useLocation, useNavigate } from 'react-router-dom';
import {
  dataService,
  MutationKeys,
  buildLoginRedirectUrl,
  apiBaseUrl,
  SettingsTabValues,
} from 'librechat-data-provider';
import {
  takeInstall,
  rememberInstall,
  installDestination,
  discordAuthorizeURL,
} from '~/utils/redirect';
import SetupPage from '~/components/Channels/discord/SetupPage';
import { openSettingsAtom } from '~/components/Nav/Settings';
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
      const target = discordAuthorizeURL(url);
      if (!target) throw new Error('Invalid Discord authorization URL');
      return target;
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
  if (resumed && !install.isError) return <p role="status">{localize('com_ui_discord_opening')}</p>;
  if (!destination || storageFailed)
    return <Alert variant="error">{localize('com_ui_discord_install_error')}</Alert>;
  const reauthentication = axios.isAxiosError(install.error) && install.error.response?.data?.error;
  const reauthenticate = reauthentication?.code === 'reauthenticate';
  let action:
    | 'com_ui_discord_continue_setup'
    | 'com_ui_retry'
    | 'com_auth_session_check_sign_in_again' = 'com_ui_discord_continue_setup';
  if (reauthenticate) action = 'com_auth_session_check_sign_in_again';
  else if (install.isError) action = 'com_ui_retry';
  return (
    <>
      <p className="text-text-secondary text-sm">
        {localize('com_ui_discord_app_id')}: {destination.input.applicationId}
      </p>
      {install.isLoading && <p role="status">{localize('com_ui_discord_opening')}</p>}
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
        {localize(action)}
      </Button>
    </>
  );
}

export default function DiscordInstall() {
  const localize = useLocalize();
  const openSettings = useSetAtom(openSettingsAtom);
  return (
    <SetupPage title={localize('com_ui_discord_install')}>
      <AuthContextProvider>
        <Install />
      </AuthContextProvider>
      <Button asChild variant="outline">
        <Link
          to="/c/new"
          onClick={() => openSettings({ tab: SettingsTabValues.ACCOUNT, section: 'connections' })}
        >
          {localize('com_ui_discord_manage_settings')}
        </Link>
      </Button>
    </SetupPage>
  );
}

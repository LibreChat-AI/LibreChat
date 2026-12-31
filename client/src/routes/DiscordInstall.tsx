import { useEffect, useRef, useState } from 'react';
import axios from 'axios';
import { useMutation } from '@tanstack/react-query';
import { Alert, Button, ErrorCard } from '@librechat/client';
import { Link, Navigate, useLocation, useNavigate } from 'react-router-dom';
import { dataService, MutationKeys, apiBaseUrl } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import {
  takeInstall,
  rememberInstall,
  installDestination,
  discordAuthorizeURL,
} from '~/utils/redirect';
import useLoadFailure, { retryAction } from '~/hooks/useLoadFailure';
import SetupPage from '~/components/Channels/discord/SetupPage';
import { AuthContextProvider } from '~/hooks/AuthContext';
import { useGetStartupConfig } from '~/data-provider';
import { useAuthContext, useLocalize } from '~/hooks';
import Loading from '~/components/Channels/Loading';

const openAuthorization = { onSuccess: (target: string) => window.location.assign(target) };

function Install() {
  const localize = useLocalize();
  const location = useLocation();
  const navigate = useNavigate();
  const { data: config } = useGetStartupConfig();
  const { isAuthReady, isAuthenticated, user } = useAuthContext();
  const destination = installDestination(location.search);
  const attempted = useRef(false);
  const deadline = useRef<number>();
  const returning = useRef<{ id: string; tenantId?: string }>();
  const [storageFailed, setStorageFailed] = useState(false);
  const install = useMutation({
    mutationKey: [MutationKeys.discordGuildInstall],
    mutationFn: async (input: Parameters<typeof dataService.connectDiscordGuild>[0]) => {
      const { url } = await dataService.connectDiscordGuild(input);
      const target = discordAuthorizeURL(url);
      if (!target) throw new Error('Invalid Discord authorization URL');
      return target;
    },
  });
  const { mutate } = install;
  const installFailure = useLoadFailure(
    {
      data: install.data,
      error: install.error,
      isError: install.isError,
      isFetching: install.isLoading,
      refetch: () => {
        if (!destination) return undefined;
        if (deadline.current !== undefined && deadline.current <= Date.now()) {
          navigate('/c/new', { replace: true });
          return undefined;
        }
        return install
          .mutateAsync({ ...destination.input, returning: returning.current }, openAuthorization)
          .then(
            () => ({ isError: false }),
            (error) => ({ isError: true, error }),
          );
      },
    },
    destination?.path,
  );
  const page = (children: ReactNode, primary?: ReactNode) => (
    <SetupPage
      title={localize('com_ui_discord_install')}
      actions={
        <>
          <Button asChild variant="outline">
            <Link to="/settings/connections">{localize('com_ui_discord_manage_settings')}</Link>
          </Button>
          {primary}
        </>
      }
    >
      {children}
    </SetupPage>
  );
  useEffect(() => {
    if (!isAuthReady || !isAuthenticated || !user || attempted.current) return;
    attempted.current = true;
    deadline.current = takeInstall(location.pathname + location.search + location.hash, user);
    if (!deadline.current || !destination) {
      navigate('/c/new', { replace: true });
      return;
    }
    returning.current = { id: user.id, tenantId: user.tenantId };
    mutate({ ...destination.input, returning: returning.current }, openAuthorization);
  }, [isAuthReady, isAuthenticated, user, location, destination, navigate, mutate]);
  if (
    axios.isAxiosError(install.error) &&
    install.error.response?.data?.error?.code === 'identity_changed'
  )
    return <Navigate to="/c/new" replace />;
  if (!isAuthReady) return page(<Loading />);
  if (!isAuthenticated) return <Navigate to="/c/new" replace />;
  if (!installFailure) return page(<Loading label="com_ui_discord_opening" />);
  if (!destination || storageFailed)
    return page(<Alert variant="error">{localize('com_ui_discord_install_error')}</Alert>);
  const reauthentication =
    axios.isAxiosError(installFailure.error) && installFailure.error.response?.data?.error;
  const reauthenticate = reauthentication?.code === 'reauthenticate';
  return page(
    <>
      <p className="text-text-secondary text-sm">
        {localize('com_ui_discord_app_id')}:{' '}
        <span className="font-mono">{destination.input.applicationId}</span>
      </p>
      {reauthenticate ? (
        <Alert variant="error">{localize('com_ui_discord_install_reauth')}</Alert>
      ) : (
        <ErrorCard
          message={localize('com_ui_discord_install_error')}
          manualRetryFailed={installFailure.manualRetryFailed}
          action={retryAction(installFailure, localize('com_ui_retry'))}
        />
      )}
    </>,
    reauthenticate ? (
      <Button
        type="button"
        disabled={install.isLoading}
        onClick={() => {
          if (deadline.current !== undefined && deadline.current <= Date.now()) {
            navigate('/c/new', { replace: true });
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
        {localize('com_auth_session_check_sign_in_again')}
      </Button>
    ) : undefined,
  );
}

export default function DiscordInstall() {
  return (
    <AuthContextProvider>
      <Install />
    </AuthContextProvider>
  );
}

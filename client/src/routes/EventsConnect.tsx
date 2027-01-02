import { useEffect, useState } from 'react';
import { buildLoginRedirectUrl } from 'librechat-data-provider';
import { Alert, ErrorCard, Spinner, useToastContext } from '@librechat/client';
import { Navigate, useHref, useLocation, useNavigate, useParams } from 'react-router-dom';
import type { AdminConnection } from 'librechat-data-provider';
import type { Pending } from '~/components/Events/pending';
import { isProvider, providerLabels, returnPath, take } from '~/components/Events/pending';
import { retryAction, useQueryFailure } from '~/hooks/useLoadFailure';
import { useAuthContext, useClockFormat, useLocalize } from '~/hooks';
import { useEventSetupAccess } from '~/data-provider/Events';
import { setupErrorCode } from '~/components/Events/errors';
import { activityHref } from '~/components/Workspace/paths';
import { AuthContextProvider } from '~/hooks/AuthContext';
import Connections from '~/components/Events/Connections';
import Callback from '~/components/Events/Callback';
import Letters from '~/components/Events/Letters';
import Sources from '~/components/Events/Sources';

function Loading() {
  const localize = useLocalize();
  return (
    <p role="status" className="text-text-secondary flex items-center gap-2 text-sm">
      <Spinner className="size-4" />
      <span>{localize('com_ui_loading')}</span>
    </p>
  );
}

function Page({ pending, unknown }: { pending?: Pending; unknown: boolean }) {
  const localize = useLocalize();
  const hour12 = useClockFormat();
  const location = useLocation();
  const { isAuthenticated, isAuthReady } = useAuthContext();
  const navigate = useNavigate();
  const base = useHref('/').replace(/\/?$/, '/');
  const { showToast } = useToastContext();
  const access = useEventSetupAccess(isAuthReady && isAuthenticated);
  const accessFailure = useQueryFailure(access);
  if (!isAuthReady) {
    return <Loading />;
  }
  if (!isAuthenticated) {
    // The callback was taken off the address already, so sign-in is handed the bare path.
    return <Navigate to={buildLoginRedirectUrl(location.pathname, '', '')} replace />;
  }
  if (access.isLoading && !accessFailure) {
    return <Loading />;
  }
  if (setupErrorCode(accessFailure?.error ?? access.error) === 'AGENT_EVENTS_NOT_SUPPORTED') {
    return <Alert variant="warning">{localize('com_ui_automations_unavailable_clustered')}</Alert>;
  }
  if (accessFailure || access.data == null) {
    return (
      <ErrorCard
        message={localize('com_ui_events_connections_error')}
        manualRetryFailed={accessFailure?.manualRetryFailed}
        action={retryAction(accessFailure, localize('com_ui_retry'))}
      />
    );
  }
  if (pending != null) {
    const back = returnPath();
    const provider = pending.provider;
    function onBound(connection: AdminConnection) {
      const active = connection.status === 'active';
      showToast({
        message: active
          ? localize('com_ui_events_connect_done', { 0: connection.account.name })
          : localize('com_ui_events_connect_done_suspended', {
              0: connection.account.name,
              1: localize(providerLabels[provider]),
            }),
        status: active ? 'success' : 'warning',
        duration: 8000,
      });
      const url = back && new URL(back, window.location.origin);
      if (url && url.pathname.startsWith(base) && url.searchParams.has('subscription')) {
        navigate(
          {
            pathname: '/' + url.pathname.slice(base.length).replace(/^\/+/, ''),
            search: url.search,
            hash: url.hash,
          },
          { replace: true },
        );
        return;
      }
      navigate(activityHref(`tab=connections&provider=${provider}`), { replace: true });
    }
    return (
      <>
        <Callback pending={pending} access={access.data} onBound={onBound} />
        {back != null && (
          <a className="text-text-primary text-sm underline" href={back}>
            {localize('com_ui_events_connect_back')}
          </a>
        )}
      </>
    );
  }
  return (
    <>
      {unknown && <Alert variant="warning">{localize('com_ui_events_connect_unknown')}</Alert>}
      <Connections access={access.data} />
      <Sources access={access.data} />
      <Letters access={access.data} hour12={hour12} />
    </>
  );
}

/**
 * Finishes provider returns before handing off to Automations. Direct setup links still work.
 */
export default function EventsConnect() {
  const localize = useLocalize();
  const { provider } = useParams();
  const location = useLocation();
  const navigate = useNavigate();
  const known = isProvider(provider);
  const [pending] = useState(() => take(provider));
  useEffect(() => {
    if (!location.search && !location.hash) {
      return;
    }
    // The address bar is clean already; this brings the router's own location in line.
    navigate({ pathname: location.pathname, search: '', hash: '' }, { replace: true });
  }, [location.search, location.hash, location.pathname, navigate]);

  return (
    <main className="bg-surface-primary text-text-primary min-h-screen">
      <div className="mx-auto flex w-full max-w-xl flex-col gap-4 p-4 sm:p-6">
        <h1 className="text-xl font-semibold wrap-anywhere">
          {localize('com_ui_events_connect_title')}
        </h1>
        <p className="text-text-secondary text-sm wrap-anywhere">
          {localize('com_ui_events_connections_description')}
        </p>
        {location.search || location.hash ? (
          <Loading />
        ) : (
          <AuthContextProvider>
            <Page pending={pending} unknown={provider != null && !known} />
          </AuthContextProvider>
        )}
      </div>
    </main>
  );
}

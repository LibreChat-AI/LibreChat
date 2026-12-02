import { useEffect, useState } from 'react';
import { Alert, Button, Spinner } from '@librechat/client';
import { buildLoginRedirectUrl } from 'librechat-data-provider';
import { Navigate, useLocation, useNavigate, useParams } from 'react-router-dom';
import type { Pending } from '~/components/Events/pending';
import { useAuthContext, useClockFormat, useLocalize } from '~/hooks';
import { isProvider, take } from '~/components/Events/pending';
import { useEventSetupAccess } from '~/data-provider/Events';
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
  const access = useEventSetupAccess(isAuthReady && isAuthenticated);
  if (!isAuthReady) {
    return <Loading />;
  }
  if (!isAuthenticated) {
    // The callback was taken off the address already, so sign-in is handed the bare path.
    return <Navigate to={buildLoginRedirectUrl(location.pathname, '', '')} replace />;
  }
  if (access.isLoading) {
    return <Loading />;
  }
  if (access.isError || access.data == null) {
    return (
      <div className="flex flex-col items-start gap-2">
        <Alert variant="error">{localize('com_ui_events_connections_error')}</Alert>
        <Button
          type="button"
          variant="outline"
          disabled={access.isFetching}
          onClick={() => void access.refetch()}
        >
          {localize('com_ui_retry')}
        </Button>
      </div>
    );
  }
  return (
    <>
      {unknown && <Alert variant="warning">{localize('com_ui_events_connect_unknown')}</Alert>}
      {pending != null && <Callback pending={pending} access={access.data} />}
      <Connections access={access.data} />
      <Sources access={access.data} />
      <Letters access={access.data} hour12={hour12} />
    </>
  );
}

/**
 * Where a provider returns after an install, and where whoever holds the events grants manages
 * this tenant's connections. A callback's code and state are taken off the address before
 * sign-in, the router or anything else can read it.
 */
export default function EventsConnect() {
  const localize = useLocalize();
  const { provider } = useParams();
  const location = useLocation();
  const navigate = useNavigate();
  const known = isProvider(provider);
  const [pending] = useState(() => (known ? take(provider) : undefined));
  useEffect(() => {
    if (!location.search && !location.hash) {
      return;
    }
    // The address bar is clean already; this brings the router's own location in line.
    navigate({ pathname: location.pathname, search: '', hash: '' }, { replace: true });
  }, [location.search, location.hash, location.pathname, navigate]);

  return (
    <main className="bg-surface-primary text-text-primary min-h-screen">
      <div className="mx-auto flex max-w-xl flex-col gap-4 p-6">
        <h1 className="text-xl font-semibold">{localize('com_ui_events_connect_title')}</h1>
        <p className="text-text-secondary text-sm">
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

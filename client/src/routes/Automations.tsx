import { useEffect } from 'react';
import { Alert } from '@librechat/client';
import { Navigate, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { useOpenEventConnections } from '~/components/Events/state';
import OpenSidebar from '~/components/Chat/Menus/OpenSidebar';
import useDrawerViewport from '~/hooks/Nav/useDrawerViewport';
import { activityHref } from '~/components/Workspace/paths';
import { isProvider } from '~/components/Events/pending';
import Schedule from '~/components/Automations/Schedule';
import Activity from '~/components/Automations/Activity';
import { useQueryFailure } from '~/hooks/useLoadFailure';
import { useGetStartupConfig } from '~/data-provider';
import { useLocalize, usePageTitle } from '~/hooks';
import Event from '~/components/Automations/Event';
import LoadError from '~/components/ui/LoadError';

function rewriteLegacyActivityParams(params: URLSearchParams, scopeEveryone: boolean) {
  const next = new URLSearchParams(params);
  next.delete('tab');
  const subscription = next.get('subscription');
  if (subscription != null && subscription !== '') {
    next.delete('subscription');
    if (!scopeEveryone && !next.has('automation')) {
      next.set('automation', `event:${subscription}`);
    }
  }
  if (scopeEveryone) {
    next.set('scope', 'everyone');
  }
  return next;
}

/**
 * Automations page: `/workspace/automations/activity` is Activity, `?schedule=` opens the
 * full-page schedule editor, `?subscription=` opens the full-page event trigger editor, and
 * legacy tab URLs redirect cleanly (`?tab=connections` opens Settings > Account > Connected
 * accounts).
 */
export default function Automations() {
  const startup = useGetStartupConfig();
  const { data: config, isSuccess } = startup;
  const configFailure = useQueryFailure(startup);
  const localize = useLocalize();
  const mobile = useDrawerViewport();
  usePageTitle(localize('com_ui_automations'));
  if (isSuccess && config.automationsUnavailable !== 'clustered') {
    return <AvailableAutomations />;
  }
  let body = (
    <p role="status" className="text-text-secondary text-sm">
      {localize('com_ui_loading')}
    </p>
  );
  if (isSuccess) {
    body = <Alert variant="warning">{localize('com_ui_automations_unavailable_clustered')}</Alert>;
  } else if (configFailure != null) {
    body = (
      <LoadError
        title={localize('com_ui_automations_load_error')}
        failure={configFailure}
        className="min-h-0 flex-1"
      />
    );
  }
  return (
    <main className="bg-surface-primary-alt text-text-primary flex h-full flex-col gap-4 p-4 md:p-6">
      <header className="flex items-center gap-3">
        {mobile && <OpenSidebar className="size-9 shrink-0" />}
        <h1 className="text-base font-semibold">{localize('com_ui_automations')}</h1>
      </header>
      {body}
    </main>
  );
}

function AvailableAutomations() {
  const navigate = useNavigate();
  const { state } = useLocation();
  const [params, setParams] = useSearchParams();
  const openEventConnections = useOpenEventConnections();
  const schedule = params.get('schedule');
  const subscription = params.get('subscription');
  const tab = params.get('tab');

  useEffect(() => {
    if (tab !== 'connections') {
      return;
    }
    const provider = params.get('provider') ?? undefined;
    openEventConnections({ provider: isProvider(provider) ? provider : undefined });
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.delete('tab');
        next.delete('provider');
        return next;
      },
      { replace: true },
    );
  }, [tab, params, openEventConnections, setParams]);

  if (tab === 'activity') {
    const next = rewriteLegacyActivityParams(params, false);
    const query = next.toString();
    return <Navigate to={activityHref(query)} replace />;
  }

  if (tab === 'all') {
    const next = rewriteLegacyActivityParams(params, true);
    return <Navigate to={activityHref(next.toString())} replace />;
  }

  function leave() {
    if (typeof state?.automationList === 'string') {
      navigate(
        { pathname: '/workspace/automations', search: state.automationList },
        { replace: true, state: { automationSearch: state.automationSearch } },
      );
      return;
    }
    setParams((prev) => {
      const next = new URLSearchParams(prev);
      if (schedule) {
        next.delete('schedule');
      } else {
        next.delete('subscription');
        next.delete('provider');
      }
      next.delete('agent');
      return next;
    });
  }

  if (schedule != null && schedule !== '') {
    return <Schedule id={schedule} agentId={params.get('agent') || undefined} onLeave={leave} />;
  }

  if (subscription != null && subscription !== '') {
    return (
      <Event
        id={subscription}
        provider={params.get('provider')}
        agentId={params.get('agent')}
        onLeave={leave}
      />
    );
  }

  return <Activity />;
}

/**
 * The address the Events page had: kept so links to it and its tabs land on the matching
 * Automations route.
 */
export function EventsRedirect() {
  const { search } = useLocation();
  const params = new URLSearchParams(search);
  const tab = params.get('tab');
  let target = params;
  if (tab === 'activity') {
    target = rewriteLegacyActivityParams(params, false);
  } else if (tab === 'all') {
    target = rewriteLegacyActivityParams(params, true);
  } else if (tab === 'subscriptions') {
    params.delete('tab');
  }
  const query = target.toString();
  return <Navigate to={activityHref(query)} replace />;
}

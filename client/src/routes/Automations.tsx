import { useEffect } from 'react';
import { Navigate, useLocation, useSearchParams } from 'react-router-dom';
import { useOpenEventConnections } from '~/components/Events/state';
import Schedule from '~/components/Automations/Schedule';
import Activity from '~/components/Automations/Activity';
import Event from '~/components/Automations/Event';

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
 * Automations page: `/automations` is Activity, `?schedule=` opens the full-page schedule editor,
 * `?subscription=` opens the full-page event trigger editor, and legacy tab URLs redirect cleanly
 * (`?tab=connections` opens Settings > Account > Connected accounts).
 */
export default function Automations() {
  const [params, setParams] = useSearchParams();
  const openEventConnections = useOpenEventConnections();
  const schedule = params.get('schedule');
  const subscription = params.get('subscription');
  const tab = params.get('tab');

  useEffect(() => {
    if (tab !== 'connections') {
      return;
    }
    openEventConnections({ openDialog: true });
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.delete('tab');
        return next;
      },
      { replace: true },
    );
  }, [tab, openEventConnections, setParams]);

  if (tab === 'activity') {
    const next = rewriteLegacyActivityParams(params, false);
    const query = next.toString();
    return <Navigate to={`/automations${query ? `?${query}` : ''}`} replace />;
  }

  if (tab === 'all') {
    const next = rewriteLegacyActivityParams(params, true);
    return <Navigate to={`/automations?${next.toString()}`} replace />;
  }

  if (schedule != null && schedule !== '') {
    return (
      <Schedule
        id={schedule}
        agentId={params.get('agent') || undefined}
        onLeave={() =>
          setParams((prev) => {
            const next = new URLSearchParams(prev);
            next.delete('schedule');
            next.delete('agent');
            return next;
          })
        }
      />
    );
  }

  if (subscription != null && subscription !== '') {
    return (
      <Event
        id={subscription}
        provider={params.get('provider')}
        agentId={params.get('agent')}
        onLeave={() =>
          setParams((prev) => {
            const next = new URLSearchParams(prev);
            next.delete('subscription');
            next.delete('provider');
            next.delete('agent');
            return next;
          })
        }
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
  return <Navigate to={`/automations${query ? `?${query}` : ''}`} replace />;
}

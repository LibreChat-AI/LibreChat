import { Navigate, useLocation, useSearchParams } from 'react-router-dom';
import AutomationsBody from '~/components/Automations/Page';
import Schedule from '~/components/Automations/Schedule';
import Activity from '~/components/Automations/Activity';

/**
 * Automations page: `/automations` is Activity, `?schedule=` opens the full-page schedule editor,
 * and legacy tab URLs redirect cleanly. `?tab=connections` and `?subscription=` stay wired to the
 * legacy page until PRs 3 and 4 move event editing into the panel and Connections into Settings.
 */
export default function Automations() {
  const [params, setParams] = useSearchParams();
  const schedule = params.get('schedule');
  const tab = params.get('tab');
  const subscription = params.get('subscription');

  if (tab === 'activity') {
    const next = new URLSearchParams(params);
    next.delete('tab');
    const query = next.toString();
    return <Navigate to={`/automations${query ? `?${query}` : ''}`} replace />;
  }

  if (tab === 'all') {
    const next = new URLSearchParams(params);
    next.delete('tab');
    next.set('scope', 'everyone');
    return <Navigate to={`/automations?${next.toString()}`} replace />;
  }

  if (schedule != null && schedule !== '') {
    return (
      <Schedule
        id={schedule}
        onLeave={() =>
          setParams((prev) => {
            const next = new URLSearchParams(prev);
            next.delete('schedule');
            return next;
          })
        }
      />
    );
  }

  if (tab === 'connections' || (subscription != null && subscription !== '')) {
    return <AutomationsBody />;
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
  if (tab === 'subscriptions' || tab === 'activity') {
    params.delete('tab');
  } else if (tab === 'all') {
    params.delete('tab');
    params.set('scope', 'everyone');
  }
  const query = params.toString();
  return <Navigate to={`/automations${query ? `?${query}` : ''}`} replace />;
}

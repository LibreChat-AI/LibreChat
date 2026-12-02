import { Navigate, useLocation } from 'react-router-dom';
import AutomationsBody from '~/components/Automations/Page';

/** Automations: everything that runs an agent with nobody at the keyboard, in one place. */
export default function Automations() {
  return <AutomationsBody />;
}

/**
 * The address the Events page had: kept, so a link to it (and its tab and subscription) still
 * lands in Automations.
 */
export function EventsRedirect() {
  const { search } = useLocation();
  const params = new URLSearchParams(search);
  if (params.get('tab') === 'subscriptions') params.delete('tab');
  const query = params.toString();
  return <Navigate to={`/automations${query ? `?${query}` : ''}`} replace />;
}

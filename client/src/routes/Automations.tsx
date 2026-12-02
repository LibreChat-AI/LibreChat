import { Navigate, useLocation } from 'react-router-dom';
import AutomationsBody from '~/components/Automations/Page';
import { useLocalize } from '~/hooks';

/** Automations: everything that runs an agent with nobody at the keyboard, in one place. */
export default function Automations() {
  const localize = useLocalize();
  return (
    <div className="bg-presentation text-text-primary h-full overflow-y-auto">
      <div className="mx-auto flex max-w-3xl flex-col gap-4 px-4 py-6 sm:px-6">
        <h1 className="text-xl font-semibold">{localize('com_ui_automations')}</h1>
        <p className="text-text-secondary text-sm">{localize('com_ui_automations_description')}</p>
        <AutomationsBody />
      </div>
    </div>
  );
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

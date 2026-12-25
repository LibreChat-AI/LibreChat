import { useRef } from 'react';
import { Workflow } from 'lucide-react';
import { EmptyState, Spinner } from '@librechat/client';
import { PermissionTypes, Permissions } from 'librechat-data-provider';
import type { ConnectionProvider, Subscription } from 'librechat-data-provider';
import { useAllEventSubscriptions, useEventConnections } from '~/data-provider/Events';
import { useGetStartupConfig } from '~/data-provider';
import Back from '~/components/Workspace/Page/Back';
import { useHasAccess, useLocalize } from '~/hooks';
import type { LoadFailure } from '~/hooks/useLoadFailure';
import useLoadFailure from '~/hooks/useLoadFailure';
import LoadError from '~/components/ui/LoadError';
import { AutomationFrame } from './Schedule';
import EventPage from './EventPage';
import '~/components/Workspace/Page/page.css';

/** Address value that opens the full-page editor on a new event subscription. */
export const NEW_EVENT = 'new';

const PROVIDERS = new Set<ConnectionProvider>(['github', 'linear', 'webhook']);

function parseProvider(value?: string | null): ConnectionProvider | undefined {
  if (value != null && PROVIDERS.has(value as ConnectionProvider)) {
    return value as ConnectionProvider;
  }
  return undefined;
}

/**
 * Full-page event trigger editor route inside Automations (`?subscription=<id>` or `?subscription=new`).
 * Mirrors `Schedule.tsx` for loading, error, missing, and permission-denied states.
 */
export default function Event(props: {
  id: string;
  provider?: string | null;
  agentId?: string | null;
  onLeave: () => void;
}) {
  return (
    <AutomationFrame>
      <EventEditorRoute {...props} />
    </AutomationFrame>
  );
}

function EventEditorRoute({
  id,
  provider,
  agentId,
  onLeave,
}: {
  id: string;
  provider?: string | null;
  agentId?: string | null;
  onLeave: () => void;
}) {
  const localize = useLocalize();
  const { data: startupConfig } = useGetStartupConfig();
  const eventsOn = startupConfig?.agentEventsEnabled === true;
  const mayUse = useHasAccess({
    permissionType: PermissionTypes.AGENT_EVENTS,
    permission: Permissions.USE,
  });
  const mayCreate = useHasAccess({
    permissionType: PermissionTypes.AGENT_EVENTS,
    permission: Permissions.CREATE,
  });
  const canUse = eventsOn && mayUse;
  const canCreate = canUse && mayCreate;

  const subscriptions = useAllEventSubscriptions(canUse);
  const connections = useEventConnections(canUse);
  const isNew = id === NEW_EVENT;
  const stored = isNew
    ? undefined
    : subscriptions.data?.subscriptions.find((subscription) => subscription.id === id);
  const lastStoredRef = useRef<Subscription | undefined>(undefined);
  if (stored != null) {
    lastStoredRef.current = stored;
  } else if (isNew || lastStoredRef.current?.id !== id) {
    lastStoredRef.current = undefined;
  }
  const resolved = stored ?? lastStoredRef.current;
  const removed = !isNew && stored == null && lastStoredRef.current != null;

  const subscriptionsError = useLoadFailure(subscriptions);
  const connectionsError = useLoadFailure(connections);
  const failures = [resolved == null ? subscriptionsError : null, connectionsError].filter(
    (failure) => failure != null,
  );
  const loadError: LoadFailure | null =
    canUse && failures.length > 0
      ? {
          error: failures[0].error,
          isRetrying: failures.some((failure) => failure.isRetrying),
          retry: () => failures.forEach((failure) => failure.retry()),
        }
      : null;

  if (
    canUse &&
    loadError == null &&
    ((resolved == null && subscriptions.isLoading) ||
      (connections.data == null && connections.isLoading))
  ) {
    return (
      <div role="status" className="flex justify-center py-10">
        <Spinner />
        <span className="sr-only">{localize('com_ui_loading')}</span>
      </div>
    );
  }

  const loadFailed = loadError != null;
  const missing = canUse && !isNew && resolved == null;
  const denied = !canUse || (isNew && !canCreate);

  if (loadFailed || missing || denied) {
    return (
      <section data-workspace-wide="" className="flex h-full min-h-0 flex-col">
        <Back
          parent={localize('com_ui_automations')}
          backLabel={localize('com_ui_schedule_back')}
          name={localize(
            loadFailed ? 'com_ui_automations_col_automation' : 'com_ui_automations_event_not_found',
          )}
          unsaved={false}
          onLeave={onLeave}
          onSaveAndLeave={(leave) => leave()}
        />
        {loadError ? (
          <LoadError title={localize('com_ui_automations_load_error')} failure={loadError} />
        ) : (
          <EmptyState
            icon={Workflow}
            title={localize(
              denied ? 'com_ui_no_read_access' : 'com_ui_automations_event_not_found',
            )}
            description={
              denied ? undefined : localize('com_ui_automations_event_not_found_description')
            }
          />
        )}
      </section>
    );
  }

  const parsedProvider = parseProvider(provider);
  const resolvedAgentId = agentId || undefined;

  return (
    <EventPage
      key={isNew ? `new:${parsedProvider ?? ''}:${resolvedAgentId ?? ''}` : id}
      subscription={resolved}
      initialProvider={parsedProvider}
      agentId={resolvedAgentId}
      connections={connections.data ?? []}
      decided={subscriptions.data?.actors}
      placeholders={subscriptions.data?.placeholders === true}
      ruleLimit={subscriptions.data?.rules}
      manualRuns={subscriptions.data?.manualRuns === true && subscriptions.data?.recorded !== false}
      removed={removed}
      onLeave={onLeave}
    />
  );
}

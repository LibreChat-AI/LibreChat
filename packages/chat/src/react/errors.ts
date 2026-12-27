import { useMemo, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { EModelEndpoint } from 'librechat-data-provider';
import type { ErrorEndpoint, ErrorEnvironment, ErrorSource } from '../core/errors';
import type { AgentBuilderAccess, MessagePartsBalanceDisplay } from './host';
import { resolveErrorEndpoint } from '../core/errors';
import { useMessagePartsHost } from './host';

const NO_ENVIRONMENT: ErrorEnvironment = {};
const useNoEnvironment = (): ErrorEnvironment => NO_ENVIRONMENT;

const NO_BUILDER: AgentBuilderAccess = { canUseBuilder: false, isAdmin: false };
const useNoBuilder = (): AgentBuilderAccess => NO_BUILDER;

const CREDITS: MessagePartsBalanceDisplay = { display: 'credits' };
const useCredits = (): MessagePartsBalanceDisplay => CREDITS;

/**
 * Who produced a failure: the row's own identity, resolved against what the host knows about the
 * chat it renders in (`useErrorEnvironment`). Error content renders in the chat, in search results
 * and in shared links, so the copy reading this has to work without a provider name.
 */
export function useErrorEndpoint(source?: ErrorSource, payloadEndpoint?: string): ErrorEndpoint {
  const useEnvironment = useMessagePartsHost().useErrorEnvironment ?? useNoEnvironment;
  const environment = useEnvironment(source);
  const { t } = useTranslation();
  return useMemo(
    () => resolveErrorEndpoint(source, payloadEndpoint, environment, (key) => t(key)),
    [source, payloadEndpoint, environment, t],
  );
}

/** Whether the reader may open the agent builder; nobody may where the host does not say. */
export function useAgentBuilderAccess(): AgentBuilderAccess {
  const useAccess = useMessagePartsHost().useAgentBuilderAccess ?? useNoBuilder;
  return useAccess();
}

/**
 * What this reader can do about a failure of a saved agent.
 *
 * "Open the agent builder" has to be something this reader can do. The side panel offers the
 * builder only while agents are configured, the builder is not disabled, and the reader holds both
 * USE and CREATE; inside it, an agent is editable with an EDIT grant or by an administrator, the
 * same checks the builder applies. An absent agent is also the expected state on shared links and
 * search results, so editability is never claimed without the map identifying the agent.
 */
export function useAgentRemedy({ agent, endpointsConfig }: ErrorEndpoint): {
  canEdit: boolean;
  /** Who to ask where the reader cannot edit; empty when the agent names nobody. */
  contactName: string;
  supportEmail: string;
} {
  const { canUseBuilder, isAdmin } = useAgentBuilderAccess();
  const agentsConfig = endpointsConfig?.[EModelEndpoint.agents];
  const builderAvailable =
    agentsConfig != null && agentsConfig.disableBuilder !== true && canUseBuilder;
  const supportName = agent?.support_contact?.name?.trim() ?? '';
  const supportEmail = agent?.support_contact?.email?.trim() ?? '';
  const ownerName = agent?.owner_contact?.name?.trim() ?? '';
  return {
    canEdit: agent != null && builderAvailable && (agent.isEditable !== false || isAdmin),
    contactName: supportName !== '' || supportEmail !== '' ? supportName : ownerName,
    supportEmail,
  };
}

/** How the deployment shows balances; credits where the host does not say. */
export function useBalanceDisplay(): MessagePartsBalanceDisplay {
  const useDisplay = useMessagePartsHost().useBalanceDisplay ?? useCredits;
  return useDisplay();
}

const subscribe = (onChange: () => void) => {
  window.addEventListener('online', onChange);
  window.addEventListener('offline', onChange);
  return () => {
    window.removeEventListener('online', onChange);
    window.removeEventListener('offline', onChange);
  };
};

/** `navigator.onLine` is only trustworthy when false: a captive portal or a dead
 *  route still reports true. Use it to name the cause of a failure, never to block a request. */
const getSnapshot = () => navigator.onLine;
const getServerSnapshot = () => true;

/** Whether the browser reports a network connection. */
export function useOnline(): boolean {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}

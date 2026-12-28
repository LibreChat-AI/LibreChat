import { AgentCapabilities } from 'librechat-data-provider';
import type { TAgentsEndpoint } from 'librechat-data-provider';
import { isEphemeralAgent } from '~/common';

/** The heading of the page, where focus goes when a dialog led there. */
export const HEADING_ID = 'agent-secrets';

type Config = Partial<Pick<TAgentsEndpoint, 'capabilities'>> | null;

/** Whether the operator allows secrets. Without that, saved ones can still be removed. */
export const allowsSecrets = (config?: Config): boolean =>
  config?.capabilities?.includes(AgentCapabilities.secrets) === true;

export const isStoredAgent = (agentId?: string | null): agentId is string =>
  agentId != null && agentId !== '' && !isEphemeralAgent(agentId);

/** Whether an agent in the builder can have secrets: it is stored, and the operator allows them. */
export const canHaveSecrets = (agentId?: string | null, config?: Config): boolean =>
  isStoredAgent(agentId) && allowsSecrets(config);

import { AgentCapabilities } from 'librechat-data-provider';
import type { TAgentsEndpoint } from 'librechat-data-provider';
import { isEphemeralAgent } from '~/common';

/** The heading of the page, where focus goes when a dialog led there. */
export const HEADING_ID = 'agent-secrets';

/** Whether an agent in the builder can have secrets: it is stored, and the operator allows them. */
export function canHaveSecrets(
  agentId?: string | null,
  config?: Partial<Pick<TAgentsEndpoint, 'capabilities'>> | null,
): boolean {
  return (
    agentId != null &&
    agentId !== '' &&
    !isEphemeralAgent(agentId) &&
    config?.capabilities?.includes(AgentCapabilities.secrets) === true
  );
}

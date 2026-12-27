import { AgentCapabilities } from 'librechat-data-provider';
import { useAgentPanelContext } from '~/Providers';
import { isEphemeralAgent } from '~/common';

/** Whether an agent in the builder can have secrets: it is stored, and the operator allows them. */
export function useSecretsShown(agentId?: string | null): boolean {
  const { agentsConfig } = useAgentPanelContext();
  return (
    agentId != null &&
    agentId !== '' &&
    !isEphemeralAgent(agentId) &&
    agentsConfig?.capabilities?.includes(AgentCapabilities.secrets) === true
  );
}

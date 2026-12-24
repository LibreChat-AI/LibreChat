import { EModelEndpoint, a2aAgentCard, getEndpointField } from 'librechat-data-provider';
import type { Agent } from 'librechat-data-provider';
import { useGetEndpointsQuery, useGetStartupConfig } from '~/data-provider';

/** The address that another app calls a stored agent at over A2A, or nothing when it cannot. */
export default function useA2ACard(
  agent: Partial<Pick<Agent, 'id' | 'sdk_runtime'>> | null | undefined,
): string | undefined {
  const { data: endpoints } = useGetEndpointsQuery();
  const { data: startup } = useGetStartupConfig();
  const serving = getEndpointField(endpoints, EModelEndpoint.agents, 'a2aServing') === true;
  /** An agent that runs elsewhere is not offered to others. */
  if (!serving || !startup?.serverDomain || !agent?.id || agent.sdk_runtime != null)
    return undefined;
  return a2aAgentCard(startup.serverDomain, agent.id);
}

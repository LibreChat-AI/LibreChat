import { getDefaultParamsEndpoint, reasoningOverrideSchema } from 'librechat-data-provider';
import type { Agent, TEndpointsConfig } from 'librechat-data-provider';
import type { ReasoningCapabilityResult } from '~/types';
import { resolveLoadedReasoningOverride } from '~/modelSpecs/reasoningOverride';

/** The settings that hold a named level. Which of them a model has depends on its provider. */
const LEVEL_KEYS = ['reasoning_effort', 'effort', 'thinkingLevel'] as const;

export interface RemoteReasoningDeps {
  loadEndpointConfig: (endpoint: string) => Promise<TEndpointsConfig | undefined>;
  loadReasoningCapabilities: (endpoint: string) => Promise<ReasoningCapabilityResult>;
}

/**
 * The model parameters of an agent whose caller asks for a reasoning effort, by the rules of the
 * level picker in web chat. Nothing when the agent's model does not take that effort.
 */
export async function resolveRemoteReasoning(
  { agent, effort }: { agent: Agent; effort: unknown },
  deps: RemoteReasoningDeps,
): Promise<Record<string, unknown> | undefined> {
  const { provider } = agent;
  const overrides = LEVEL_KEYS.flatMap((key) => {
    const { data } = reasoningOverrideSchema.safeParse({ key, value: effort });
    return data && effort !== '' ? [data] : [];
  });
  if (!provider || overrides.length === 0) {
    return undefined;
  }
  const endpointsConfig = await deps.loadEndpointConfig(provider);
  for (const reasoningOverride of overrides) {
    const result = await resolveLoadedReasoningOverride(
      {
        endpointsConfig,
        reasoningOverride,
        isAgent: true,
        endpoint: provider,
        endpointOption: { agent, model_parameters: { ...agent.model_parameters } },
        defaultParamsEndpoint: getDefaultParamsEndpoint(endpointsConfig, provider),
      },
      deps.loadReasoningCapabilities,
    );
    if (result.ok) {
      return result.modelParameters;
    }
  }
  return undefined;
}

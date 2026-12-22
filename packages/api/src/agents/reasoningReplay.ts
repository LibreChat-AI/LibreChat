import { Providers } from '@librechat/agents';
import type { PromptCacheConfig } from './promptCache';
import { isAnthropicBearerClientFactory } from '~/endpoints/anthropic/bearer';
import { isStableContextEnabled } from './promptCache';

/**
 * Whether the signed reasoning of Claude, on Anthropic or Bedrock, is stored and replayed (needs
 * `stableContext`); other Bedrock models do not sign theirs. A block whose prefix changed is
 * dropped by the provider (`drop_block`) or, when Bedrock rejects it, by the SDK's one retry
 * without the restored blocks.
 */
export function replaysSignedReasoning(
  config: PromptCacheConfig | null | undefined,
  provider?: string | null,
  model?: string | null,
): boolean {
  const signs =
    provider === Providers.ANTHROPIC ||
    (provider === Providers.BEDROCK && model?.toLowerCase().includes('claude') === true);
  return signs && isStableContextEnabled(config);
}

/**
 * Whether a run's Anthropic client speaks the Anthropic Messages API: not a custom client such as
 * Vertex AI, which may reject the beta header the SDK binds replayed blocks with. A custom base URL
 * (a reverse proxy) counts, since `stableContext` is an explicit opt-in; the proxy has to forward
 * the `anthropic-beta` header.
 */
export function callsAnthropicMessagesApi(llmConfig: object | null | undefined): boolean {
  const createClient = (llmConfig as { createClient?: unknown } | null)?.createClient;
  return createClient == null || isAnthropicBearerClientFactory(createClient);
}

/**
 * Whether `getLLMConfig` turned thinking-block binding off because `dropParams` removes `thinking`
 * or `clientOptions`. Replay needs the binding, and the SDK turns it back on for agents that replay.
 */
function omitsThinkingBinding(llmConfig: object | null | undefined): boolean {
  return (
    (llmConfig as { dropMismatchedThinkingBlocks?: unknown } | null)
      ?.dropMismatchedThinkingBlocks === false
  );
}

/**
 * Identity of the model a history is restored for, as `formatAgentMessages` compares it with the
 * model that signed each stored reasoning block. Undefined when the agent's reasoning is neither
 * stored nor replayed: `createRun` records it only when this is defined, so both use one gate.
 * `modelName` is the alias some client options use for `model`; `model_parameters` is the
 * agent's resolved `llmConfig` (a Vertex AI client sets `createClient` there).
 */
export function getReasoningReplayTarget(
  config: PromptCacheConfig | null | undefined,
  agent: {
    provider?: string | null;
    model?: string | null;
    model_parameters?: object | null;
  },
): { provider: string; model: string } | undefined {
  const params = agent.model_parameters as { model?: unknown; modelName?: unknown } | null;
  const candidates = [params?.model, params?.modelName, agent.model];
  const model = candidates.find(
    (value): value is string => typeof value === 'string' && value !== '',
  );
  if (model == null || agent.provider == null) {
    return undefined;
  }
  const replays =
    replaysSignedReasoning(config, agent.provider, model) &&
    (agent.provider !== Providers.ANTHROPIC ||
      (callsAnthropicMessagesApi(agent.model_parameters) &&
        !omitsThinkingBinding(agent.model_parameters)));
  return replays ? { provider: agent.provider, model } : undefined;
}

/**
 * History format options for signed reasoning: with `stableContext`, the Anthropic / Bedrock
 * reasoning of earlier turns goes back as it was sent, to the model that signed it only. Empty
 * when it is not replayed, so the options stay as without it.
 */
export function getReasoningReplayFormatOptions(
  config: PromptCacheConfig | null | undefined,
  agent: Parameters<typeof getReasoningReplayTarget>[1],
): { replayProviderReasoning?: { provider: string; model: string } } {
  const target = getReasoningReplayTarget(config, agent);
  return target != null ? { replayProviderReasoning: target } : {};
}

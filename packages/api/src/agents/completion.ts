import { inputTokensIncludesCache } from 'librechat-data-provider';
import type { UsageMetadata } from '~/stream/interfaces/IJobStore';

/**
 * Cache-creation (write) tokens across provider shapes: langchain's
 * `input_token_details.cache_creation`, Anthropic's `cache_creation_input_tokens`,
 * and OpenAI GPT-5.6+'s `cache_write_tokens` (nested or top-level). Kept in one
 * place so the completion-token and billing splits never diverge.
 */
export function getCacheCreationTokens(usage: UsageMetadata): number {
  return (
    Number(usage.input_token_details?.cache_creation) ||
    Number(usage.input_token_details?.cache_write_tokens) ||
    Number(usage.cache_creation_input_tokens) ||
    Number(usage.cache_write_tokens) ||
    0
  );
}

/**
 * Resolves `completionTokens` for billing, repairing providers whose
 * `usage_metadata.output_tokens` undercounts.
 *
 * The documented `UsageMetadata` contract (`@langchain/core`) is
 * `total_tokens === input_tokens + output_tokens`. Compliant providers
 * (OpenAI, Anthropic, Google API via agents' `CustomChatGoogleGenerativeAI`)
 * include any reasoning/thinking tokens inside `output_tokens` already,
 * so the invariant holds and this function is a no-op for them.
 *
 * **Vertex AI undercount (issue #13006):** `@langchain/google-common`'s streaming
 * path emits `output_tokens = candidatesTokenCount` and drops `thoughtsTokenCount`,
 * so `total - input > output`. The gap is recovered as `total - input`.
 *
 * **Bedrock cache inflation:** additive providers keep cache tokens
 * separate from `input_tokens`, making
 * `total = input + output + cache_read + cache_creation`. Without adjustment
 * the Vertex recovery fires on every cached step and returns
 * `output + cache_read + cache_creation` instead of `output`, inflating
 * completion counts by orders of magnitude. The fix subtracts the cache
 * adjustment before the gap test — but only for additive providers; subset
 * providers (Anthropic, Google, OpenAI, …) already include cache inside
 * `input_tokens` so their `cacheAdjustment` is zero and the Vertex recovery
 * is unaffected.
 */
export function resolveCompletionTokens(usage: UsageMetadata): number {
  const output = Number(usage.output_tokens) || 0;
  const total = Number(usage.total_tokens) || 0;
  const input = Number(usage.input_tokens) || 0;

  // For additive providers (Bedrock), cache tokens are separate
  // from input_tokens and are included in total_tokens, widening the gap
  // independently of any missing thinking tokens. Subtract them so the gap
  // check only fires when output_tokens genuinely undercounts (Vertex case).
  // Subset providers fold cache into input_tokens, so their adjustment is 0.
  const cacheRead =
    Number(usage.input_token_details?.cache_read) || Number(usage.cache_read_input_tokens) || 0;
  const cacheCreation = getCacheCreationTokens(usage);
  const cacheAdjustment = inputTokensIncludesCache(usage.provider) ? 0 : cacheRead + cacheCreation;

  if (total > input + output + cacheAdjustment) {
    return total - input - cacheAdjustment;
  }
  return output;
}

/** How much of what a model wrote in one call went into thinking. */
export interface ThinkingShare {
  reasoningTokens: number;
  /** Everything the call wrote, thinking included. */
  outputTokens: number;
}

/** Reads the share from what the provider reported, or nothing where it does not count thinking. */
export function readThinkingShare(usage?: UsageMetadata | null): ThinkingShare | undefined {
  const details = usage?.output_token_details;
  const reasoningTokens = Number(details?.reasoning ?? details?.reasoning_tokens) || 0;
  if (!usage || reasoningTokens <= 0) return undefined;
  const outputTokens = resolveCompletionTokens(usage);
  return outputTokens >= reasoningTokens ? { reasoningTokens, outputTokens } : undefined;
}

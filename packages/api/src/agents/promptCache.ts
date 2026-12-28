import type { ConversationAnchorSource } from './conversation';
import type { GenerationJobMetadata } from '~/types';
import { toValidISOString } from './conversation';

/**
 * Code-unit ascending order, independent of locale. Provider prompt caches key on the
 * `tools` array and system prompt, so MCP servers and tools are materialized in this
 * order to keep the prefix stable across selection order and catalog key order.
 */
export function sortNames(names: Iterable<string>): string[] {
  return [...names].sort((a, b) => {
    if (a === b) {
      return 0;
    }
    return a < b ? -1 : 1;
  });
}

/** The part of the app config that holds the agents prompt-cache settings. */
export interface PromptCacheConfig {
  endpoints?: { agents?: { promptCache?: { stableContext?: boolean } } };
}

/** `endpoints.agents.promptCache.stableContext`; off, requests are built as before. */
export function isStableContextEnabled(config?: PromptCacheConfig | null): boolean {
  return config?.endpoints?.agents?.promptCache?.stableContext === true;
}

/** Names in code-unit order with `stableContext`, so the tools array does not depend on selection order; as given otherwise. */
export function orderNames(
  config: PromptCacheConfig | null | undefined,
  names: Iterable<string>,
): string[] {
  return isStableContextEnabled(config) ? sortNames(names) : [...names];
}

/** Providers whose requests carry explicit prompt-cache breakpoints, switched on by `promptCache`. */
const PROMPT_CACHE_PROVIDERS = new Set<string>(['anthropic', 'openrouter', 'bedrock']);

/** Whether the agent's requests use a prompt cache the user can lose by changing the prompt. */
export function hasProviderPromptCache(agent: {
  provider?: string;
  model_parameters?: { promptCache?: unknown } | null;
}): boolean {
  return (
    agent.provider != null &&
    PROMPT_CACHE_PROVIDERS.has(agent.provider) &&
    agent.model_parameters?.promptCache === true
  );
}

/**
 * The time prompt date variables resolve against: with `stableContext` the
 * conversation start, so the prompt reads the same on every turn; otherwise the
 * turn start.
 */
export function getPromptTime(
  config: PromptCacheConfig | null | undefined,
  times?: { turnStartedAt?: number; conversationCreatedAt?: string } | null,
): string | number | undefined {
  return isStableContextEnabled(config)
    ? (times?.conversationCreatedAt ?? times?.turnStartedAt)
    : times?.turnStartedAt;
}

/**
 * Whether dated text reads the same on every turn, so that it can stand in front of the history.
 * Without a conversation to date from, as when an API caller sends the history itself, it changes
 * on every request and would keep the provider from reusing its cache of that history.
 */
export function isDatedByConversation(
  config: PromptCacheConfig | null | undefined,
  times?: { conversationCreatedAt?: string } | null,
): boolean {
  return isStableContextEnabled(config) && times?.conversationCreatedAt != null;
}

/** Pin the exact timestamp used for generation, including before a new conversation is saved. */
export function getPromptAnchorMetadata(
  config: PromptCacheConfig | undefined,
  createdAt: string,
): Pick<GenerationJobMetadata, 'conversationCreatedAt'> | undefined {
  return isStableContextEnabled(config) ? { conversationCreatedAt: createdAt } : undefined;
}

/** Use trusted job metadata or the conversation already reloaded after the resume claim. */
export function restorePromptTimes(
  req: {
    config?: PromptCacheConfig;
    turnStartedAt?: number;
    conversationCreatedAt?: string;
    resolvedConversation?: ConversationAnchorSource | null;
  },
  job: { createdAt: number; metadata?: Pick<GenerationJobMetadata, 'conversationCreatedAt'> },
): void {
  req.turnStartedAt = job.createdAt;
  if (isStableContextEnabled(req.config)) {
    req.conversationCreatedAt =
      toValidISOString(job.metadata?.conversationCreatedAt) ??
      toValidISOString(req.resolvedConversation?.createdAt);
  }
}

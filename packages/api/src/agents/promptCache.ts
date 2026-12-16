import type { ConversationAnchorSource } from './conversation';
import type { GenerationJobMetadata } from '~/types';
import { toValidISOString } from './conversation';

/** The part of the app config that holds the agents prompt-cache settings. */
export interface PromptCacheConfig {
  endpoints?: { agents?: { promptCache?: { stableContext?: boolean } } };
}

/** `endpoints.agents.promptCache.stableContext`; off, requests are built as before. */
export function isStableContextEnabled(config?: PromptCacheConfig | null): boolean {
  return config?.endpoints?.agents?.promptCache?.stableContext === true;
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

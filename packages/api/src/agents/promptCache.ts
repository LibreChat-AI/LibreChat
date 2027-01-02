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

/**
 * The time prompt date variables resolve against: the conversation start, so the prompt reads
 * the same on every turn, or the turn start without a conversation.
 */
export function getPromptTime(
  times?: { turnStartedAt?: number; conversationCreatedAt?: string } | null,
): string | number | undefined {
  return times?.conversationCreatedAt ?? times?.turnStartedAt;
}

/**
 * Whether dated text reads the same on every turn, so that it can stand in front of the history.
 * Without a conversation to date from, as when an API caller sends the history itself, it changes
 * on every request and would keep the provider from reusing its cache of that history.
 */
export function isDatedByConversation(times?: { conversationCreatedAt?: string } | null): boolean {
  return times?.conversationCreatedAt != null;
}

/** Use trusted job metadata or the conversation already reloaded after the resume claim. */
export function restorePromptTimes(
  req: {
    turnStartedAt?: number;
    conversationCreatedAt?: string;
    resolvedConversation?: ConversationAnchorSource | null;
  },
  job: { createdAt: number; metadata?: Pick<GenerationJobMetadata, 'conversationCreatedAt'> },
): void {
  req.turnStartedAt = job.createdAt;
  req.conversationCreatedAt =
    toValidISOString(job.metadata?.conversationCreatedAt) ??
    toValidISOString(req.resolvedConversation?.createdAt);
}

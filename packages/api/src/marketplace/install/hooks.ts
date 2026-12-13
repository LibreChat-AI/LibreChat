import type { LinkedInstructionsCache } from '~/agents/instructions/linked';
import { invalidateLinkedPrompt } from '~/agents/instructions/linked';

/** The prompt installer's cache hooks: a promoted or removed copy drops its linked-instructions entries. */
export function createPromptCacheHooks(cache: LinkedInstructionsCache): {
  onPromoted: (groupId: string) => Promise<unknown>;
  onRemoved: (groupId: string) => Promise<unknown>;
} {
  const clear = (groupId: string) => invalidateLinkedPrompt(cache, groupId, []);
  return { onPromoted: clear, onRemoved: clear };
}

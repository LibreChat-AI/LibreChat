import type { ContextEntry, TurnContextAgent } from './registry';
import type { PromptCacheConfig } from '../promptCache';
import type { ContextAgent } from '../systemParts';
import type { ToolPlan } from './tools';
import {
  LEDGER_PART_KEYS,
  renderAnchorText,
  findContextSource,
  compareContextKeys,
} from './registry';
import { ContextPartKeys, contributeContext, setConversationContext } from '../systemParts';
import { isStableContextEnabled } from '../promptCache';
import { applyToolPlan } from './tools';

/** The fields of a history row the turn context reads. */
export interface TurnContextMessage {
  messageId?: string | null;
  isCreatedByUser?: boolean;
  content?: unknown;
  /** Changes announced with this user message. */
  contextUpdates?: readonly ContextEntry[] | null;
  /** Anchor of the segment that starts after this message's summary. */
  contextAnchor?: readonly ContextEntry[] | null;
}

/** Reads the anchor stored on a conversation. */
export type GetConvoContextAnchor = (
  user: string,
  conversationId: string,
) => Promise<readonly ContextEntry[] | null | undefined>;

/** The request fields `readConversationAnchor` reads. */
export interface AnchorReadRequest {
  user?: { id?: string } | null;
  config?: PromptCacheConfig | null;
  resolvedConversation?: { contextAnchor?: readonly ContextEntry[] | null } | null;
}

/**
 * The anchor of the conversation's first context segment; null when none is stored or
 * `promptCache.stableContext` is off. Uses the conversation the ingress already read.
 */
export async function readConversationAnchor({
  req,
  conversationId,
  db,
}: {
  req: AnchorReadRequest;
  conversationId?: string;
  db: { getConvoContextAnchor?: GetConvoContextAnchor };
}): Promise<readonly ContextEntry[] | null> {
  if (!isStableContextEnabled(req.config)) {
    return null;
  }
  const resolved = req.resolvedConversation;
  if (resolved === null) {
    return null;
  }
  /** Other ingress steps (the subagent thread guard, project context) may have read the
   *  conversation without the private anchor field; an absent key means "not loaded". */
  if (resolved !== undefined && 'contextAnchor' in resolved) {
    return resolved.contextAnchor ?? null;
  }
  const userId = req.user?.id;
  if (!userId || !conversationId || typeof db.getConvoContextAnchor !== 'function') {
    return null;
  }
  return (await db.getConvoContextAnchor(userId, conversationId)) ?? null;
}

const isStateKey = (key: string) => findContextSource(key)?.kind === 'state';

const toEntry =
  (live: ReadonlyMap<string, string>) =>
  (key: string): ContextEntry => ({ key, value: live.get(key) as string });

/** The anchor of a conversation's first segment: the live state, in registry order. */
export function createAnchor(live: ReadonlyMap<string, string>): ContextEntry[] {
  return [...live.keys()].filter(isStateKey).sort(compareContextKeys).map(toEntry(live));
}

/**
 * The anchor of a segment opened by a compaction: the live state, keeping the
 * previous anchor's order so the system prompt changes as late as possible.
 * Keys switched off since are dropped, new keys are appended in registry order.
 */
export function reanchor(
  previous: readonly ContextEntry[] | null | undefined,
  live: ReadonlyMap<string, string>,
): ContextEntry[] {
  const kept = (previous ?? [])
    .map(({ key }) => key)
    .filter((key) => live.has(key) && isStateKey(key));
  const keptKeys = new Set(kept);
  const added = [...live.keys()]
    .filter((key) => isStateKey(key) && !keptKeys.has(key))
    .sort(compareContextKeys);
  return [...kept, ...added].map(toEntry(live));
}

/** Drops entries no registered source owns, e.g. written by a newer version. */
export function readEntries(entries: readonly ContextEntry[] | null | undefined): ContextEntry[] {
  return (entries ?? []).filter(
    (entry) =>
      typeof entry?.key === 'string' &&
      (entry.value === null || typeof entry.value === 'string') &&
      findContextSource(entry.key) != null,
  );
}

/** The system prompt text of a segment's anchor. */
export interface RenderedAnchor {
  block: string;
  /** Text of the anchored memory; empty when the segment has none or it is withheld. */
  memoryBlock: string;
  /** The anchored memory, for content inspection. */
  memoryTexts: string[];
}

/** Renders an anchor for the system prompt, leaving out the withheld keys. */
export function renderAnchor(
  anchor: readonly ContextEntry[],
  withheld: ReadonlySet<string>,
  agent: TurnContextAgent,
): RenderedAnchor {
  const blocks: string[] = [];
  let memory: string | undefined;
  for (const { key, value } of anchor) {
    if (value == null || withheld.has(key)) {
      continue;
    }
    if (key === ContextPartKeys.memory) {
      memory = value;
    }
    const text = renderAnchorText(key, value, agent);
    if (text !== '') {
      blocks.push(text);
    }
  }
  return {
    block: blocks.join('\n\n'),
    memoryBlock: memory != null ? renderAnchorText(ContextPartKeys.memory, memory, agent) : '',
    memoryTexts: memory != null ? [memory] : [],
  };
}

/**
 * Renders the agent's system prompt from the segment's anchor instead of the
 * live parts, so it stays byte-identical until the next compaction; the live
 * changes reach the model as updates in the history. With a tool plan, the
 * tools and the MCP server instructions come from the anchor too: the caller
 * leaves the live MCP instructions out of `instructions`.
 */
export function applyTurnContext(
  agent: TurnContextAgent,
  plan: { block: string; keepLiveMemory?: boolean; tools?: ToolPlan },
): void {
  const keys = plan.keepLiveMemory
    ? LEDGER_PART_KEYS.filter((key) => key !== ContextPartKeys.memory)
    : LEDGER_PART_KEYS;
  setConversationContext(agent, keys, plan.block);
  if (plan.tools == null) {
    return;
  }
  applyToolPlan(agent, plan.tools);
  if (plan.tools.mcpInstructions !== '') {
    agent.instructions = [agent.instructions, plan.tools.mcpInstructions]
      .filter(Boolean)
      .join('\n\n')
      .trim();
  }
}

/**
 * Gives an agent that reads the conversation without being the primary one (a handoff target) the
 * segment's anchored memory in its conversation block, where it stays byte-identical until the
 * next compaction. The memory changes announced on the history messages reach it as they reach
 * the primary agent, so a live copy in its per-turn tail, which the SDK relocates next to the
 * newest user message, would move every turn and rewrite what its earlier turns were bound to.
 * Only for an agent whose memory is the one the plan anchors (same partition and key format).
 */
export function applyTurnMemoryToAgent(agent: ContextAgent, plan: { memoryBlock: string }): void {
  contributeContext(agent, ContextPartKeys.conversation, plan.memoryBlock);
}

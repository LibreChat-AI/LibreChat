import { logger, isMemoryAgentEnabled } from '@librechat/data-schemas';
import type { MemoryScope } from 'librechat-data-provider';
import type { ContextEntry, SnapshotRequest, TurnContextAgent } from './registry';
import type { HistoryLedger, TurnContextUpdates } from '../contextUpdates';
import type { GetConvoContextAnchor, TurnContextMessage } from './anchor';
import type { AnchorStoreDb, PendingContextAnchor } from './store';
import type { ReusedUserMessage } from '~/messages/history';
import type { PromptCacheConfig } from '../promptCache';
import type { AgentRunContext } from '../context';
import type { TurnContextPin } from './pin';
import type { TurnPlan } from './ledger';
import { applyTurnContext, applyTurnMemoryToAgent, readConversationAnchor } from './anchor';
import { agentHasInlineMemoryTools, getMemoryAgentId } from '../memory';
import { isStableContextEnabled } from '../promptCache';
import { findSummarySegment } from '../contextUpdates';
import { getSafeErrorMetadata } from '~/utils/errors';
import { createSendSnapshot } from './registry';
import { planTurnContext } from './ledger';

/** The request fields the turn context reads and writes. */
export interface TurnContextRequest extends SnapshotRequest {
  user?: { id?: string } | null;
  config?: SnapshotRequest['config'] &
    PromptCacheConfig & {
      summarization?: { reserveRatio?: number } | null;
    };
  /** The conversation as the ingress read it, with its anchor when `stableContext` is on. */
  resolvedConversation?: { contextAnchor?: readonly ContextEntry[] | null } | null;
  /** Set here for the user message this turn sends, stored with it by the save. */
  turnContextUpdates?: TurnContextUpdates;
  body?: { isRegenerate?: boolean } | null;
}

export type { PendingContextAnchor } from './store';
export { storePendingContextAnchor } from './store';

type MemoryContext = { withKeys?: string; withoutKeys?: string } | null | undefined;
type RunAgent = TurnContextAgent & {
  memory_scope?: MemoryScope;
  instructions?: string | null;
  maxContextTokens?: number;
};

/** The database methods the turn context uses. */
export interface TurnContextDb extends AnchorStoreDb {
  getConvoContextAnchor?: GetConvoContextAnchor;
}

/** A turn's context with `promptCache.stableContext`, prepared by `prepareTurnContext`. */
export interface TurnContext {
  plan: TurnPlan & { memoryBlock: string; block: string };
  /** The history pass renders the message updates through it (`createHistoryPrompt`). */
  ledger: HistoryLedger;
  pending?: PendingContextAnchor;
  pin: TurnContextPin;
  primary: RunAgent;
  /** Agents whose run reads the conversation: the sent message carries their retrieved context. */
  conversationAgents: ReadonlySet<object>;
  /** True when memory stays live per agent instead of entering the shared transcript ledger. */
  keepLiveMemory: boolean;
  /** A handoff target on the primary agent's memory reads the anchored memory, not a live copy. */
  sharesMemory: (agent: RunAgent) => boolean;
}

/** `select` for a conversation read that also feeds the turn context. */
export function withContextAnchorSelect(
  config: PromptCacheConfig | null | undefined,
  select?: string,
): string | undefined {
  return isStableContextEnabled(config) ? `${select ?? ''} +contextAnchor`.trim() : select;
}

/** `getConvo` options for a conversation read that also feeds the turn context. */
export function withContextAnchorRead<T extends { omitMessages?: boolean }>(
  config: PromptCacheConfig | null | undefined,
  options?: T,
): (T & { contextAnchor?: boolean }) | undefined {
  return isStableContextEnabled(config)
    ? ({ ...options, contextAnchor: true } as T & { contextAnchor: boolean })
    : options;
}

interface TurnContextParams {
  req: TurnContextRequest;
  agent: RunAgent | null | undefined;
  /** The other agents of the run. */
  agents?: Iterable<RunAgent>;
  messages: readonly TurnContextMessage[];
  opts?: { isEdited?: boolean; isCompaction?: boolean; isRegenerate?: boolean } | null;
  reusedUserMessage?: ReusedUserMessage;
  /** The memories read at the start of the turn. */
  memories: Promise<MemoryContext>;
  conversationId?: string;
  /** A warm event actor continues from its checkpoint, not from the rendered history. */
  continuation?: string | null;
  deferCurrent?: boolean;
  /** Context window budget used to estimate which historical updates survive SDK pruning. */
  maxContextTokens?: number;
  db: Pick<TurnContextDb, 'getConvoContextAnchor'>;
}

const DEFAULT_RESERVE_RATIO = 0.05;
const REPLY_PRIMER_TOKENS = 3;

function computeRetainedFrom({
  messagesLength,
  visibleFrom,
  counts,
  maxContextTokens,
  reserveRatio = DEFAULT_RESERVE_RATIO,
  instructionTokens,
}: {
  messagesLength: number;
  visibleFrom: number;
  counts: Record<number, number>;
  maxContextTokens: number;
  reserveRatio?: number;
  instructionTokens: number;
}): number {
  const reserve =
    reserveRatio > 0 && reserveRatio < 1 ? Math.round(maxContextTokens * reserveRatio) : 0;
  const budget = maxContextTokens - reserve - instructionTokens - REPLY_PRIMER_TOKENS;
  if (budget <= 0) {
    return Math.max(visibleFrom, messagesLength - 1);
  }
  let used = 0;
  for (let i = messagesLength - 1; i >= visibleFrom; i--) {
    const tokens = counts[i] ?? 0;
    if (used + tokens > budget) {
      return Math.min(messagesLength - 1, i + 1);
    }
    used += tokens;
  }
  return visibleFrom;
}

/**
 * Plans the primary agent's context for the turn being sent: the segment anchor its system
 * prompt is rendered from, and the `<context_update>` lines of each history message, which the
 * history pass renders through `ledger`. The user message sent this turn stores its net change
 * (`req.turnContextUpdates`); a regeneration renders the entries stored with the message it
 * repeats and writes nothing. With `deferCurrent` the sent message's update waits for the
 * retrieved context (`createHistoryPrompt().complete`).
 *
 * Returns undefined synchronously, leaving the prompt and its timing as without the setting, when
 * `promptCache.stableContext` is off or the run continues a warm event actor checkpoint.
 */
export function prepareTurnContext(
  params: TurnContextParams,
): Promise<TurnContext | undefined> | undefined {
  const { req, agent, continuation } = params;
  if (agent == null || continuation === 'warm' || !isStableContextEnabled(req.config)) {
    return undefined;
  }
  return planTurn({ ...params, agent });
}

/** State fields written on the client when a turn context is resolved. */
export interface TurnContextHolder {
  pendingContextAnchor?: PendingContextAnchor;
  turnContextPin?: TurnContextPin;
}

/**
 * Resolves the turn context and records its pending anchor and pause pin on `target`,
 * clearing both when no turn context is active.
 */
export function resolveTurnContext(
  params: TurnContextParams,
  target?: TurnContextHolder,
): Promise<TurnContext | undefined> {
  const source = prepareTurnContext(params);
  const resolved = (async () => {
    const turnContext = source ? await source : undefined;
    if (target != null) {
      target.pendingContextAnchor = turnContext?.pending;
      target.turnContextPin = turnContext?.pin;
    }
    return turnContext;
  })();
  /** Safe to start ahead of `Promise.all`: the awaited promise still propagates any error. */
  void resolved.catch(() => {});
  return resolved;
}

async function planTurn({
  req,
  agent,
  agents = [],
  messages,
  opts,
  reusedUserMessage,
  memories: memoriesPromise,
  conversationId,
  deferCurrent = false,
  maxContextTokens,
  db,
}: TurnContextParams & { agent: RunAgent }): Promise<TurnContext | undefined> {
  const [conversationAnchor, memories] = await Promise.all([
    readConversationAnchor({ req, conversationId, db }).catch((error: unknown) => {
      logger.error('[turnContext] Failed to read the context anchor', getSafeErrorMetadata(error));
      throw error;
    }),
    memoriesPromise,
  ]);

  const lastIndex = messages.length - 1;
  const current = messages[lastIndex];
  const regenerates = opts?.isRegenerate === true || req.body?.isRegenerate === true;
  /** A regeneration rebuilds the user message it repeats; the stored row keeps its updates. */
  const repeated =
    regenerates && reusedUserMessage?.id === current?.messageId
      ? reusedUserMessage?.contextUpdates
      : undefined;
  /** A row stored without updates (a warm actor turn, or sent before `stableContext`) is planned
   *  like a sent message, so its retrieved context and queued files are not lost; only a send
   *  stores the updates. */
  const plansCurrent =
    current?.isCreatedByUser === true &&
    opts?.isEdited !== true &&
    opts?.isCompaction !== true &&
    repeated == null;
  const sends = plansCurrent && !regenerates;
  const memoryAgentEnabled = isMemoryAgentEnabled(req.config?.memory);
  const peerAgents = [...agents].filter((other) => other !== agent);
  const matchesPrimaryMemory = (other: RunAgent) =>
    (memoryAgentEnabled || agentHasInlineMemoryTools(other)) &&
    getMemoryAgentId(other) === getMemoryAgentId(agent) &&
    agentHasInlineMemoryTools(other) === agentHasInlineMemoryTools(agent);
  /**
   * Every top-level agent in the graph sees the shared user-message transcript.
   * Keep memory out of the shared ledger whenever a peer uses a different memory
   * partition or visibility so one partition's updates never leak into another's
   * history; each agent then keeps its own live memory in its system prompt.
   */
  const keepLiveMemory = peerAgents.some((other) => !matchesPrimaryMemory(other));

  const segment = findSummarySegment(messages);
  const currentIndex = plansCurrent ? lastIndex : undefined;
  const plan = planTurnContext({
    messages,
    segment,
    conversationAnchor,
    currentIndex,
    snapshot: createSendSnapshot({
      agent,
      req,
      memories: keepLiveMemory ? undefined : memories,
    }),
  });

  const conversationAgents = new Set<object>([agent, ...peerAgents]);
  const carrierId = segment.carrier >= 0 ? messages[segment.carrier].messageId : undefined;
  const windowBudget = maxContextTokens ?? agent.maxContextTokens;
  const pin: TurnContextPin = {
    messageId: carrierId ?? null,
    withheld: [...plan.withheld],
    ...(plan.opened && { anchor: plan.anchor }),
    ...(keepLiveMemory && { keepLiveMemory: true }),
  };
  return {
    plan,
    ledger: {
      segment,
      deferredIndex: deferCurrent ? currentIndex : undefined,
      setRetrievedContext: plan.setRetrievedContext,
      previewLines: (message, i) =>
        plan.previewLines(
          i === lastIndex && repeated != null ? { ...message, contextUpdates: repeated } : message,
          i,
        ),
      setTokenCounts: (counts) => {
        if (
          typeof windowBudget !== 'number' ||
          !Number.isFinite(windowBudget) ||
          windowBudget <= 0
        ) {
          return;
        }
        const reserveRatio = req.config?.summarization?.reserveRatio ?? DEFAULT_RESERVE_RATIO;
        const instructionChars = (agent.instructions?.length ?? 0) + plan.block.length;
        const instructionTokens = Math.ceil(instructionChars / 4);
        plan.setRetainedFrom(
          computeRetainedFrom({
            messagesLength: messages.length,
            visibleFrom: segment.visibleFrom,
            counts,
            maxContextTokens: windowBudget,
            reserveRatio,
            instructionTokens,
          }),
        );
      },
      lines: (message, i) => {
        const lines = plan.lines(
          i === lastIndex && repeated != null ? { ...message, contextUpdates: repeated } : message,
          i,
        );
        if (plan.hasMemoryUpdates) {
          pin.hasMemoryUpdates = true;
          pin.memoryUpdates = [...plan.memoryUpdateTexts];
        }
        const entries = i === currentIndex ? plan.currentEntries : undefined;
        if (sends && entries != null && current?.messageId) {
          req.turnContextUpdates = { messageId: current.messageId, entries };
        }
        return lines;
      },
    },
    pending:
      plan.anchorTarget != null && conversationId
        ? { ...plan.anchorTarget, conversationId, anchor: plan.anchor }
        : undefined,
    pin,
    primary: agent,
    conversationAgents,
    keepLiveMemory,
    sharesMemory: (other) =>
      !keepLiveMemory &&
      other !== agent &&
      conversationAgents.has(other) &&
      matchesPrimaryMemory(other),
  };
}

/**
 * The request-scoped system tail context of one agent: with a turn context the sent message
 * carries the retrieved context for every agent that reads the conversation, and a handoff
 * target sharing the primary agent's memory reads the anchored copy.
 */
export function scopeRunContext(
  turnContext: TurnContext | undefined,
  agent: RunAgent,
  runContext: AgentRunContext,
): AgentRunContext {
  if (turnContext == null) {
    return runContext;
  }
  return {
    ...runContext,
    rag: turnContext.conversationAgents.has(agent) ? undefined : runContext.rag,
    memory: turnContext.sharesMemory(agent) ? undefined : runContext.memory,
  };
}

/**
 * Renders the agents from the turn context once their parts are applied, and records the memory
 * and retrieved texts the request now carries, for the content inspection of the model-bound
 * context. Without a turn context nothing changes.
 */
export function applyTurnContextToAgents(
  turnContext: TurnContext | undefined,
  sinks: { memories?: Set<string>; files?: Set<string> } = {},
): void {
  if (turnContext == null) {
    return;
  }
  const { plan } = turnContext;
  applyTurnContext(turnContext.primary, {
    block: plan.block,
    keepLiveMemory: turnContext.keepLiveMemory,
  });
  plan.memoryTexts.forEach((text) => sinks.memories?.add(text));
  plan.ragTexts.forEach((text) => sinks.files?.add(text));
  for (const agent of turnContext.conversationAgents) {
    if (turnContext.sharesMemory(agent as RunAgent)) {
      applyTurnMemoryToAgent(agent as RunAgent, plan);
    }
  }
}

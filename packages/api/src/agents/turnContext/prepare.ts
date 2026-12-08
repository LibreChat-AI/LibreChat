import { logger, isMemoryAgentEnabled } from '@librechat/data-schemas';
import type { MemoryScope } from 'librechat-data-provider';
import type { LocatorTraversalReporter } from '../../protection/diagnostics';
import type { ContextEntry, SnapshotRequest, TurnContextAgent } from './registry';
import type { HistoryLedger, TurnContextUpdates } from '../contextUpdates';
import type { ReusedUserMessage } from '~/messages/history';
import type { PromptCacheConfig } from '../promptCache';
import type { TurnContextMessage } from './anchor';
import type { AgentRunContext } from '../context';
import type { TurnPlan } from './ledger';
import { applyTurnContext, applyTurnMemoryToAgent, readEntries } from './anchor';
import { assertModelBoundContent } from '../../middleware/modelBoundContent';
import { agentHasInlineMemoryTools, getMemoryAgentId } from '../memory';
import { planTurnContext, renderAnchor } from './ledger';
import { findSummarySegment } from '../contextUpdates';
import { isStableContextEnabled } from '../promptCache';
import { createSendSnapshot } from './registry';

type FilterConfig = Parameters<typeof assertModelBoundContent>[0];

/** The request fields the turn context reads and writes. */
export interface TurnContextRequest extends SnapshotRequest {
  user?: { id?: string } | null;
  config?: SnapshotRequest['config'] &
    PromptCacheConfig & {
      filters?: FilterConfig['filters'];
      messageFilter?: { pii?: FilterConfig['legacyPii'] };
    };
  /** The conversation as the ingress read it, with its anchor when the lever is on. */
  resolvedConversation?: { contextAnchor?: readonly ContextEntry[] | null } | null;
  /** Set here for the user message this turn sends, stored with it by the save. */
  turnContextUpdates?: TurnContextUpdates;
  body?: { isRegenerate?: boolean } | null;
}

/** An anchor this turn opened, stored once its conversation or summary message exists. */
export interface PendingContextAnchor {
  /** The message carrying the summary the segment starts after; null for the conversation. */
  messageId: string | null;
  conversationId: string;
  anchor: ContextEntry[];
}

/** What a HITL pause keeps of the turn context, so the resumed run renders the same system prompt. */
export interface TurnContextPin {
  /** The message whose summary the segment starts after; null for the conversation. */
  messageId: string | null;
  /** The anchor itself while this turn's segment may not be stored yet. */
  anchor?: ContextEntry[];
  withheld: string[];
}

type MemoryContext = { withKeys?: string; withoutKeys?: string } | null | undefined;
type RunAgent = TurnContextAgent & { memory_scope?: MemoryScope };

/** The database methods the turn context uses. */
export interface TurnContextDb {
  getConvoContextAnchor?: (
    user: string,
    conversationId: string,
  ) => Promise<readonly ContextEntry[] | null | undefined>;
  getMessages?: (
    filter: { conversationId: string; user: string; messageId: string },
    select: string,
  ) => Promise<Pick<TurnContextMessage, 'contextAnchor'>[] | null | undefined>;
  setConvoContextAnchor: (input: {
    user: string;
    conversationId: string;
    anchor: ContextEntry[];
  }) => Promise<boolean>;
  setMessageContextAnchor: (input: {
    user: string;
    messageId: string;
    anchor: ContextEntry[];
  }) => Promise<boolean>;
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

/**
 * The anchor of the conversation's first context segment; null when none is stored or
 * `promptCache.stableContext` is off. Uses the conversation the ingress already read.
 */
export async function readConversationAnchor({
  req,
  conversationId,
  db,
}: {
  req: TurnContextRequest;
  conversationId?: string;
  db: Pick<TurnContextDb, 'getConvoContextAnchor'>;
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
  db: Pick<TurnContextDb, 'getConvoContextAnchor'>;
}

/**
 * Plans the primary agent's context for the turn being sent: the segment anchor its system
 * prompt is rendered from, and the `<context_update>` lines of each history message, which the
 * history pass renders through `ledger`. The user message sent this turn stores its net change
 * (`req.turnContextUpdates`); a regeneration renders the entries stored with the message it
 * repeats and writes nothing. With `deferCurrent` the sent message's update waits for the
 * retrieved context (`createHistoryPrompt().complete`).
 *
 * Returns undefined synchronously, leaving the prompt and its timing as without the lever, when
 * `promptCache.stableContext` is off or the run continues a warm event actor checkpoint; the
 * promise resolves to undefined when the anchor cannot be read.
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
  db,
}: TurnContextParams & { agent: RunAgent }): Promise<TurnContext | undefined> {
  const [conversationAnchor, memories] = await Promise.all([
    readConversationAnchor({ req, conversationId, db }).catch((error: unknown) => {
      logger.warn('[turnContext] Failed to read the context anchor; the prompt stays live', error);
      return undefined;
    }),
    memoriesPromise,
  ]);
  if (conversationAnchor === undefined) {
    return undefined;
  }

  const lastIndex = messages.length - 1;
  const current = messages[lastIndex];
  const regenerates = opts?.isRegenerate === true || req.body?.isRegenerate === true;
  /** A regeneration rebuilds the user message it repeats; the stored row keeps its updates. */
  const repeated =
    regenerates && reusedUserMessage?.id === current?.messageId
      ? reusedUserMessage?.contextUpdates
      : undefined;
  /** A row stored without updates (a warm actor turn, or sent before the lever) is planned
   *  like a sent message, so its retrieved context and queued files are not lost; only a send
   *  stores the updates. */
  const plansCurrent =
    current?.isCreatedByUser === true &&
    opts?.isEdited !== true &&
    opts?.isCompaction !== true &&
    repeated == null;
  const sends = plansCurrent && !regenerates;
  const segment = findSummarySegment(messages);
  const currentIndex = plansCurrent ? lastIndex : undefined;
  const plan = planTurnContext({
    messages,
    segment,
    conversationAnchor,
    currentIndex,
    snapshot: createSendSnapshot({ agent, req, memories }),
  });

  const memoryAgentEnabled = isMemoryAgentEnabled(req.config?.memory);
  const conversationAgents = new Set<object>([agent, ...agents]);
  const carrierId = segment.carrier >= 0 ? messages[segment.carrier].messageId : undefined;
  return {
    plan,
    ledger: {
      segment,
      deferredIndex: deferCurrent ? currentIndex : undefined,
      setRetrievedContext: plan.setRetrievedContext,
      lines: (message, i) => {
        const lines = plan.lines(
          i === lastIndex && repeated != null ? { ...message, contextUpdates: repeated } : message,
          i,
        );
        const entries = i === currentIndex ? plan.currentEntries : undefined;
        if (sends && entries != null && entries.length > 0 && current?.messageId) {
          req.turnContextUpdates = { messageId: current.messageId, entries };
        }
        return lines;
      },
    },
    pending:
      plan.anchorTarget != null && conversationId
        ? { ...plan.anchorTarget, conversationId, anchor: plan.anchor }
        : undefined,
    pin: {
      messageId: carrierId ?? null,
      withheld: [...plan.withheld],
      ...(plan.opened && { anchor: plan.anchor }),
    },
    primary: agent,
    conversationAgents,
    sharesMemory: (other) =>
      other !== agent &&
      conversationAgents.has(other) &&
      (memoryAgentEnabled || agentHasInlineMemoryTools(other)) &&
      getMemoryAgentId(other) === getMemoryAgentId(agent) &&
      agentHasInlineMemoryTools(other) === agentHasInlineMemoryTools(agent),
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
  applyTurnContext(turnContext.primary, plan);
  plan.memoryTexts.forEach((text) => sinks.memories?.add(text));
  plan.ragTexts.forEach((text) => sinks.files?.add(text));
  for (const agent of turnContext.conversationAgents) {
    if (turnContext.sharesMemory(agent as RunAgent)) {
      applyTurnMemoryToAgent(agent as RunAgent, plan);
    }
  }
}

/** The pinned context of a paused turn, read back for its resumed run. */
export interface ResumedTurnContext {
  agent: RunAgent;
  block: string;
  memoryTexts: string[];
  pending?: PendingContextAnchor;
}

/**
 * Reads the anchor a paused turn rendered its system prompt from, as the pause pinned it on the
 * job: from the pin itself when the turn opened the segment, else from the conversation the
 * resume already read or the summary message (at most one read). Memory switched off at the pause
 * stays withheld. Undefined, leaving the prompt live, without a pin or when the anchor is gone.
 */
export async function prepareResumedTurnContext({
  req,
  agent,
  conversationId,
  pin,
  db,
}: {
  req: TurnContextRequest;
  agent: RunAgent | null | undefined;
  conversationId?: string;
  pin?: TurnContextPin | null;
  db: Pick<TurnContextDb, 'getConvoContextAnchor' | 'getMessages'>;
}): Promise<ResumedTurnContext | undefined> {
  const userId = req.user?.id;
  if (agent == null || pin == null || !userId || !isStableContextEnabled(req.config)) {
    return undefined;
  }
  try {
    let anchor: readonly ContextEntry[] | null | undefined = pin.anchor;
    if (anchor == null && pin.messageId == null) {
      anchor = await readConversationAnchor({ req, conversationId, db });
    } else if (anchor == null && conversationId && typeof db.getMessages === 'function') {
      const rows = await db.getMessages(
        { conversationId, user: userId, messageId: pin.messageId as string },
        'messageId contextAnchor',
      );
      anchor = rows?.[0]?.contextAnchor;
    }
    if (anchor == null) {
      logger.warn('[turnContext] The paused turn context anchor is gone; the prompt stays live');
      return undefined;
    }
    const entries = readEntries(anchor);
    const { block, memoryTexts } = renderAnchor(entries, new Set(pin.withheld), agent);
    return {
      agent,
      block,
      memoryTexts,
      pending:
        pin.anchor != null && conversationId
          ? { messageId: pin.messageId, conversationId, anchor: entries }
          : undefined,
    };
  } catch (error) {
    logger.warn(
      '[turnContext] Failed to read the paused turn context; the prompt stays live',
      error,
    );
    return undefined;
  }
}

/**
 * Renders the resumed run's primary agent from the paused turn's anchor and inspects the memory
 * it carries.
 * @returns the anchor still to store, if the paused turn opened its segment
 */
export function applyResumedTurnContext(
  resumed: ResumedTurnContext | undefined,
  req: TurnContextRequest,
  onTraversalFailure?: LocatorTraversalReporter,
): PendingContextAnchor | undefined {
  if (resumed == null) {
    return undefined;
  }
  applyTurnContext(resumed.agent, resumed);
  assertModelBoundContent({
    onTraversalFailure,
    filters: req.config?.filters,
    legacyPii: req.config?.messageFilter?.pii,
    agents: [resumed.agent],
    memories: resumed.memoryTexts,
  });
  return resumed.pending;
}

/**
 * Stores the anchor a turn opened, once the conversation (or the summary message) it belongs
 * to exists.
 * @returns the anchor still pending: undefined once stored, unchanged while it cannot be yet
 */
export async function storePendingContextAnchor({
  pending,
  userId,
  db,
}: {
  pending: PendingContextAnchor | undefined;
  userId: string | null | undefined;
  db: Pick<TurnContextDb, 'setConvoContextAnchor' | 'setMessageContextAnchor'>;
}): Promise<PendingContextAnchor | undefined> {
  if (pending == null || !userId) {
    return pending;
  }
  try {
    const stored =
      pending.messageId == null
        ? await db.setConvoContextAnchor({
            user: userId,
            conversationId: pending.conversationId,
            anchor: pending.anchor,
          })
        : await db.setMessageContextAnchor({
            user: userId,
            messageId: pending.messageId,
            anchor: pending.anchor,
          });
    return stored ? undefined : pending;
  } catch (error) {
    logger.error('[turnContext] Failed to store the context anchor', error);
    return pending;
  }
}

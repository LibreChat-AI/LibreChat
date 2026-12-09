import { TOOL_DISPATCHER_NAME } from '@librechat/agents';
import { logger, isMemoryAgentEnabled } from '@librechat/data-schemas';
import type { MemoryScope } from 'librechat-data-provider';
import type { MCPInstructionsOptions, MCPLookupUser, ParsedServerConfig } from '~/mcp/types';
import type { ContextEntry, SnapshotRequest, TurnContextAgent } from './registry';
import type { HistoryLedger, TurnContextUpdates } from '../contextUpdates';
import type { ReusedUserMessage } from '~/messages/history';
import type { PromptCacheConfig } from '../promptCache';
import type { TurnContextMessage } from './anchor';
import type { AgentRunContext } from '../context';
import type { LiveToolGroups, ToolPlan } from './tools';
import type { ResumedTurnContext, TurnContextPin } from './resume';
import type { TurnPlan } from './ledger';
import { getHiddenMCPServerNames, getMCPServerInstructions } from '~/mcp/instructions';
import { applyTurnContext, applyTurnMemoryToAgent } from './anchor';
import { agentHasInlineMemoryTools, getMemoryAgentId } from '../memory';
import { hasProviderPromptCache, isStableContextEnabled } from '../promptCache';
import { findSegment, planTurnContext } from './ledger';
import { collectToolGroups } from './tools';
import { createSendSnapshot } from './registry';

/** The request fields the turn context reads and writes. */
export interface TurnContextRequest extends SnapshotRequest {
  user?: MCPLookupUser | null;
  config?: SnapshotRequest['config'] & PromptCacheConfig;
  /** The conversation as the ingress read it, with its anchor when `stableContext` is on. */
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

type MemoryContext = { withKeys?: string; withoutKeys?: string } | null | undefined;
type ConfigServers = Record<string, ParsedServerConfig> | undefined;
/** Resolves the request's MCP config once, on first use (`createMCPConfigResolver`). */
export type ResolveMCPConfig = () => Promise<ConfigServers>;

/** Reads the instructions of MCP servers, by server name. */
export type ServerInstructionsReader = (
  servers: string[],
  configServers?: ConfigServers,
  user?: MCPLookupUser | null,
  options?: MCPInstructionsOptions,
) => Promise<Record<string, string>>;

/** Reads the names of the MCP servers hidden from a user. */
export type HiddenServersReader = (user?: MCPLookupUser | null) => Promise<ReadonlySet<string>>;

/** How the turn context reads the live MCP state of the primary agent's tool groups. */
export interface ToolGroupReaders {
  getServerInstructions?: ServerInstructionsReader;
  getHiddenServers?: HiddenServersReader;
}
type RunAgent = TurnContextAgent & { memory_scope?: MemoryScope };

/** The database methods the turn context uses. */
export interface TurnContextDb {
  getConvoContextAnchor?: (
    user: string,
    conversationId: string,
  ) => Promise<readonly ContextEntry[] | null | undefined>;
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
  /** Fields for the response message: why the turn re-anchored, when the user can lose a cache. */
  metadata?: { promptCacheReset: string[] };
  /** The primary agent's tool plan, once the history pass rendered the branch. */
  tools: () => ToolPlan | undefined;
}

let warnedAboutSdk = false;

/**
 * The primary agent's tool groups, sampled for the turn context. Groups need the
 * agents SDK's dispatcher; without it the tools stay as loaded, with one warning.
 */
export async function sampleToolGroups(
  agent: TurnContextAgent & Pick<MCPInstructionsOptions, 'requestScopedConnections'>,
  resolveMCPConfig: ResolveMCPConfig | undefined,
  {
    getServerInstructions = getMCPServerInstructions,
    getHiddenServers = getHiddenMCPServerNames,
  }: ToolGroupReaders,
  user?: MCPLookupUser | null,
): Promise<LiveToolGroups | undefined> {
  if (typeof TOOL_DISPATCHER_NAME !== 'string') {
    if (!warnedAboutSdk) {
      warnedAboutSdk = true;
      logger.warn(
        '[turnContext] the installed @librechat/agents has no tool dispatcher; tools are not kept stable until the SDK is updated',
      );
    }
    return undefined;
  }
  const { requestScopedConnections } = agent;
  const options =
    requestScopedConnections != null ? { requestScopedConnections, agentId: agent.id } : undefined;
  return collectToolGroups({
    agent,
    getHidden: () => getHiddenServers(user),
    getInstructions: async (servers) => {
      try {
        return await getServerInstructions(servers, await resolveMCPConfig?.(), user, options);
      } catch (error) {
        logger.warn('[turnContext] MCP server instructions unavailable', error);
        return {};
      }
    },
  });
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
  /** The request's MCP config, resolved only when a tool group needs server instructions. */
  resolveMCPConfig?: ResolveMCPConfig;
  readers?: ToolGroupReaders;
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
 * Returns undefined synchronously, leaving the prompt and its timing as without the setting, when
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
  resolveMCPConfig,
  conversationId,
  deferCurrent = false,
  db,
  readers = {},
}: TurnContextParams & { agent: RunAgent }): Promise<TurnContext | undefined> {
  const [conversationAnchor, memories, toolGroups] = await Promise.all([
    readConversationAnchor({ req, conversationId, db }).catch((error: unknown) => {
      logger.warn('[turnContext] Failed to read the context anchor; the prompt stays live', error);
      return undefined;
    }),
    memoriesPromise,
    sampleToolGroups(agent, resolveMCPConfig, readers, req.user),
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
  /** A row stored without updates (a warm actor turn, or sent before `stableContext`) is planned
   *  like a sent message, so its retrieved context and queued files are not lost; only a send
   *  stores the updates. */
  const plansCurrent =
    current?.isCreatedByUser === true &&
    opts?.isEdited !== true &&
    opts?.isCompaction !== true &&
    repeated == null;
  const sends = plansCurrent && !regenerates;
  const segment = findSegment(messages);
  const currentIndex = plansCurrent ? lastIndex : undefined;
  const plan = planTurnContext({
    messages,
    segment,
    conversationAnchor,
    currentIndex,
    regenerates,
    snapshot: createSendSnapshot({ agent, req, memories, toolGroups }),
  });

  const memoryAgentEnabled = isMemoryAgentEnabled(req.config?.memory);
  const conversationAgents = new Set<object>([agent, ...agents]);
  const { carrier } = plan.segment;
  const carrierId = carrier >= 0 ? messages[carrier].messageId : undefined;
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
      /** Read when the pause stores the pin, after the history pass rendered the branch. */
      get dispatch() {
        return plan.dispatch || undefined;
      },
    },
    ...(plan.reset != null &&
      hasProviderPromptCache(agent) && { metadata: { promptCacheReset: plan.reset } }),
    primary: agent,
    tools: plan.planTools,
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
 * carries the retrieved context for every agent that reads the conversation, a handoff
 * target sharing the primary agent's memory reads the anchored copy, and a primary agent with
 * a tool plan gets its MCP server instructions from the anchor (`applyTurnContext`).
 */
export function scopeRunContext(
  turnContext: TurnContext | ResumedTurnContext | undefined,
  agent: RunAgent,
  runContext: AgentRunContext,
): AgentRunContext {
  if (turnContext == null) {
    return runContext;
  }
  const mcpServers = agent === turnContext.primary && turnContext.tools() != null ? [] : undefined;
  if (!('conversationAgents' in turnContext)) {
    return mcpServers != null ? { ...runContext, mcpServers } : runContext;
  }
  return {
    ...runContext,
    rag: turnContext.conversationAgents.has(agent) ? undefined : runContext.rag,
    memory: turnContext.sharesMemory(agent) ? undefined : runContext.memory,
    ...(mcpServers != null && { mcpServers }),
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
  applyTurnContext(turnContext.primary, { block: plan.block, tools: turnContext.tools() });
  plan.memoryTexts.forEach((text) => sinks.memories?.add(text));
  plan.ragTexts.forEach((text) => sinks.files?.add(text));
  for (const agent of turnContext.conversationAgents) {
    if (turnContext.sharesMemory(agent as RunAgent)) {
      applyTurnMemoryToAgent(agent as RunAgent, plan);
    }
  }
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

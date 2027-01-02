import { logger, isMemoryAgentEnabled } from '@librechat/data-schemas';
import { normalizeServerName, Permissions, PermissionTypes } from 'librechat-data-provider';
import type { MemoryAccess, MemoryScope, SummarizationConfig } from 'librechat-data-provider';
import type { AllMethods } from '@librechat/data-schemas';
import type { LCToolRegistry } from '@librechat/agents';
import type { MCPInstructionsOptions, MCPLookupUser, ParsedServerConfig } from '~/mcp/types';
import type { ContextEntry, SnapshotRequest, TurnContextAgent } from './registry';
import type { MCPAccessSource, MCPInstructionsSource } from '~/mcp/instructions';
import type { LiveToolGroups, ToolDispatchOptions, ToolPlan } from './tools';
import type { HistoryLedger, TurnContextUpdates } from '../contextUpdates';
import type { GetConvoContextAnchor, TurnContextMessage } from './anchor';
import type { AnchorStoreDb, PendingContextAnchor } from './store';
import type { AgentRunContext, AgentWithTools } from '../context';
import type { ReusedUserMessage } from '~/messages/history';
import type { AdminToolFilterConfig } from '~/tools/filter';
import type { RetainedAnswers } from '../hitl/answers';
import type { TurnContextPin } from './pin';
import type { TurnPlan } from './ledger';
import {
  isToolGroupKey,
  collectToolGroups,
  hasMissingAnchoredMCPGroup,
  hasSdkToolDispatcher,
  TOOL_GROUP_PREFIX,
} from './tools';
import {
  getAccessibleMCPServerNames,
  getHiddenMCPServerNames,
  getMCPServerInstructions,
} from '~/mcp/instructions';
import { applyTurnContext, applyTurnMemoryToAgent, readConversationAnchor } from './anchor';
import { ASK_USER_QUESTION_TOOL_NAME } from '../hitl/askUserQuestionTool';
import { findSegment, planTurnContext, readTold } from './ledger';
import { getMemoryAccess, getMemoryAgentId } from '../memory';
import { getSafeErrorMetadata } from '~/utils/errors';
import { resolveCompactionPolicy } from '../overflow';
import { checkAccess } from '~/middleware/access';
import { readMemoryReader } from '../chat/state';
import { createSendSnapshot } from './registry';
import { extractMCPServers } from '../context';

/** The request fields the turn context reads and writes. */
export interface TurnContextRequest extends SnapshotRequest {
  user?: MCPLookupUser | null;
  config?: SnapshotRequest['config'] &
    AdminToolFilterConfig & {
      summarization?: SummarizationConfig | null;
    };
  /** The conversation as the ingress read it, with its anchor. */
  resolvedConversation?: { contextAnchor?: readonly ContextEntry[] | null } | null;
  /** Set here for the user message this turn sends, stored with it by the save. */
  turnContextUpdates?: TurnContextUpdates;
  body?: { isRegenerate?: boolean } | null;
}

export type { PendingContextAnchor } from './store';
export { storePendingContextAnchor } from './store';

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

/** Reads the names of all MCP servers accessible to a user. */
export type AccessibleServersReader = (
  user?: MCPLookupUser | null,
  configServers?: ConfigServers,
) => Promise<ReadonlySet<string> | undefined>;

/** How the turn context reads the live MCP state of the primary agent's tool groups. */
export interface ToolGroupReaders {
  mcpManager?: MCPInstructionsSource;
  mcpRegistry?: MCPAccessSource;
  getMCPManager?: () => MCPInstructionsSource;
  getMCPRegistry?: () => MCPAccessSource;
  getServerInstructions?: ServerInstructionsReader;
  getHiddenServers?: HiddenServersReader;
  getAccessibleServers?: AccessibleServersReader;
}

function resolveOptional<T>(value: T | undefined, getter: (() => T) | undefined): T | undefined {
  if (value != null) {
    return value;
  }
  if (getter == null) {
    return undefined;
  }
  try {
    return getter();
  } catch {
    return undefined;
  }
}

type RunAgent = TurnContextAgent &
  Pick<MCPInstructionsOptions, 'requestScopedConnections'> & {
    memory_scope?: MemoryScope;
    memory_access?: MemoryAccess | null;
    instructions?: string | null;
    maxContextTokens?: number;
    maxToolResultChars?: number;
    summarization?: SummarizationConfig;
  };

/** The database methods the turn context uses. */
export interface TurnContextDb extends AnchorStoreDb {
  getConvoContextAnchor?: GetConvoContextAnchor;
  getRoleByName?: AllMethods['getRoleByName'];
}

/** A turn's context, prepared by `prepareTurnContext`. */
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
  /** The primary agent's tool plan, once the history pass rendered the branch. */
  tools: () => ToolPlan | undefined;
}

const MCP_GROUP_PREFIX = `${TOOL_GROUP_PREFIX}mcp:`;
let warnedAboutSdk = false;

/**
 * The primary agent's tool groups, sampled for the turn context. Groups need the
 * agents SDK's dispatcher; without it the tools stay as loaded, with one warning. They stay as
 * loaded too when a read of the MCP servers fails: loading left hidden servers out already, and
 * without groups nothing anchored or announced earlier about a server reaches the model.
 */
export async function sampleToolGroups(
  agent: TurnContextAgent & Pick<MCPInstructionsOptions, 'requestScopedConnections'>,
  resolveMCPConfig: ResolveMCPConfig | undefined,
  {
    mcpManager,
    mcpRegistry,
    getMCPManager,
    getMCPRegistry,
    getServerInstructions,
    getHiddenServers,
  }: ToolGroupReaders,
  user?: MCPLookupUser | null,
  adminToolFilter?: AdminToolFilterConfig | null,
): Promise<LiveToolGroups | undefined> {
  if (!hasSdkToolDispatcher()) {
    if (!warnedAboutSdk) {
      warnedAboutSdk = true;
      logger.warn(
        '[turnContext] the installed @librechat/agents has no tool dispatcher; tools are not kept stable until the SDK is updated',
      );
    }
    return undefined;
  }
  const resolvedManager = resolveOptional(mcpManager, getMCPManager);
  const resolvedRegistry = resolveOptional(mcpRegistry, getMCPRegistry);
  const { requestScopedConnections } = agent;
  const options =
    requestScopedConnections != null ? { requestScopedConnections, agentId: agent.id } : undefined;
  let failed = false;
  const read = async <T>(what: string, load: () => Promise<T>, empty: T): Promise<T> => {
    try {
      return await load();
    } catch (error) {
      failed = true;
      logger.error(`[turnContext] Failed to read ${what}`, getSafeErrorMetadata(error));
      return empty;
    }
  };
  const groups = await collectToolGroups({
    agent,
    ...(adminToolFilter != null && { adminToolFilter }),
    getHidden: () =>
      read<ReadonlySet<string>>(
        'hidden MCP servers',
        async () =>
          getHiddenServers != null
            ? getHiddenServers(user)
            : getHiddenMCPServerNames(resolvedRegistry, user),
        new Set(),
      ),
    getInstructions: (servers) =>
      read<Record<string, string>>(
        'MCP server instructions',
        async () => {
          const configServers = await resolveMCPConfig?.();
          if (getServerInstructions != null) {
            return getServerInstructions(servers, configServers, user, options);
          }
          return resolvedManager != null
            ? getMCPServerInstructions(resolvedManager, servers, configServers, user, options)
            : {};
        },
        {},
      ),
  });
  return failed ? undefined : groups;
}

/**
 * Lazily hydrates `toolGroups.accessible` and `toolGroups.accessibleRaw` only when an anchored
 * MCP server is missing from live groups and not already in `hidden`. Distinguishes a
 * user-switched-off server (stays bound as disabled) from a removed or ACL-revoked server
 * (re-anchors and drops schemas/instructions) with zero extra reads on steady-state turns.
 * Returns the groups, or nothing when the read fails: unknown access is not access.
 */
export async function hydrateMissingMCPAccess(
  told: readonly ContextEntry[],
  toolGroups: LiveToolGroups | undefined,
  resolveMCPConfig: ResolveMCPConfig | undefined,
  { mcpRegistry, getMCPRegistry, getAccessibleServers }: ToolGroupReaders,
  user?: MCPLookupUser | null,
  getRoleByName?: AllMethods['getRoleByName'],
): Promise<LiveToolGroups | undefined> {
  if (!toolGroups || toolGroups.accessible || !hasMissingAnchoredMCPGroup(told, toolGroups)) {
    return toolGroups;
  }
  let accessible: ReadonlySet<string> | undefined;
  try {
    const configServers = await resolveMCPConfig?.();
    accessible = await (getAccessibleServers != null
      ? getAccessibleServers(user, configServers)
      : getAccessibleMCPServerNames(mcpRegistry ?? getMCPRegistry?.(), user, configServers));
    const right = { permissionType: PermissionTypes.MCP_SERVERS, permissions: [Permissions.USE] };
    const person = { id: user?.id ?? '', role: user?.role ?? '' };
    if (getRoleByName && !(await checkAccess({ ...right, user: person, getRoleByName }))) {
      accessible = new Set();
    }
  } catch (error) {
    logger.error('[turnContext] Failed to read MCP server access', getSafeErrorMetadata(error));
    return undefined;
  }
  if (accessible != null) {
    toolGroups.accessibleRaw = new Set(accessible);
    toolGroups.accessible = new Set(
      [...accessible].map((name) => `${MCP_GROUP_PREFIX}${normalizeServerName(name)}`),
    );
  }
  return toolGroups;
}

interface TurnContextParams {
  req: TurnContextRequest;
  agent: RunAgent | null | undefined;
  /** The other agents of the run. */
  agents?: Iterable<RunAgent>;
  messages: readonly TurnContextMessage[];
  /** The place of the message that tells what has changed. The last one by default. */
  index?: number;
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
  /** Context window budget used to estimate which historical updates survive SDK pruning. */
  maxContextTokens?: number;
  /** The answers the person gave on this branch. */
  answers?: RetainedAnswers | Promise<RetainedAnswers>;
  db: Pick<TurnContextDb, 'getConvoContextAnchor' | 'getRoleByName'>;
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
 * How long a tool result may be for the model to read it whole. None is trusted once the provider
 * sent shortened ones, which goes on in later turns, or where old ones are trimmed. Otherwise the
 * limit is a quarter of what the SDK allows by default, which halves it for a wide batch of calls.
 */
function readResultLimit(
  agent: RunAgent,
  messages: readonly TurnContextMessage[],
  config: SummarizationConfig | null | undefined,
  maxContextTokens: number | undefined,
): number {
  let last = messages.length - 1;
  while (last > 0 && messages[last].contextMeta == null) last--;
  const meta = messages[last]?.contextMeta;
  if (
    !maxContextTokens ||
    meta?.fading != null ||
    meta?.fadingTiers?.length ||
    config?.contextPruning?.enabled === true ||
    !agent.toolDefinitions?.some(({ name }) => name === ASK_USER_QUESTION_TOOL_NAME)
  ) {
    return 0;
  }
  return Math.min(agent.maxToolResultChars ?? Infinity, maxContextTokens * 0.3);
}

/** Whether the history fills more than half of the size at which it is summarized or cut. */
function isHalfFull(
  tokens: number,
  config: SummarizationConfig | null | undefined,
  maxContextTokens: number,
): boolean {
  const { threshold = 1 } = resolveCompactionPolicy(config?.compaction);
  const reserve = config?.reserveRatio ?? DEFAULT_RESERVE_RATIO;
  return tokens > (maxContextTokens * Math.min(threshold, 1 - reserve)) / 2;
}

/**
 * Plans the primary agent's context for the turn being sent: the segment anchor its system
 * prompt is rendered from, and the `<context_update>` lines of each history message, which the
 * history pass renders through `ledger`. The user message sent this turn stores its net change
 * (`req.turnContextUpdates`); a regeneration renders the entries stored with the message it
 * repeats and writes nothing. With `deferCurrent` the sent message's update waits for the
 * retrieved context (`createHistoryPrompt().complete`).
 *
 * Returns undefined synchronously when the run continues a warm event actor checkpoint.
 */
export function prepareTurnContext(
  params: TurnContextParams,
): Promise<TurnContext | undefined> | undefined {
  const { agent, continuation } = params;
  if (agent == null || continuation === 'warm') {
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
 * Resolves the turn context and records its pending anchor, pause pin, and reset metadata
 * on `target`, clearing all three when no turn context is active.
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
  index = messages.length - 1,
  opts,
  reusedUserMessage,
  memories: memoriesPromise,
  resolveMCPConfig,
  readers = {},
  conversationId,
  deferCurrent = false,
  maxContextTokens,
  answers: answersPromise,
  db,
}: TurnContextParams & { agent: RunAgent }): Promise<TurnContext | undefined> {
  const [answers, conversationAnchor, memories, sampled] = await Promise.all([
    answersPromise,
    readConversationAnchor({ req, conversationId, db }).catch((error: unknown) => {
      logger.error('[turnContext] Failed to read the context anchor', getSafeErrorMetadata(error));
      throw error;
    }),
    memoriesPromise,
    sampleToolGroups(agent, resolveMCPConfig, readers, req.user, req.config),
  ]);

  const current = messages[index];
  const regenerates = opts?.isRegenerate === true || req.body?.isRegenerate === true;
  /** A regeneration rebuilds the user message it repeats; the stored row keeps its updates. */
  const repeated =
    regenerates && reusedUserMessage?.id === current?.messageId
      ? reusedUserMessage?.contextUpdates
      : undefined;
  /** A row stored without updates (a warm actor turn, or an older one) is planned
   *  like a sent message, so its retrieved context and queued files are not lost; only a send
   *  stores the updates. */
  const plansCurrent =
    current?.isCreatedByUser === true &&
    opts?.isEdited !== true &&
    opts?.isCompaction !== true &&
    repeated == null;
  const sends = plansCurrent && !regenerates;
  const extracts = isMemoryAgentEnabled(req.config?.memory);
  const reader = readMemoryReader(req);
  const access = getMemoryAccess(agent, { first: true, extracts, reader });
  const peerAgents = [...agents].filter((other) => other !== agent);
  const matchesPrimaryMemory = (other: RunAgent) =>
    getMemoryAgentId(other) === getMemoryAgentId(agent) &&
    getMemoryAccess(other, { extracts, reader }) === access;
  /**
   * Every top-level agent in the graph sees the shared user-message transcript.
   * Keep memory out of the shared ledger whenever a peer uses a different memory
   * partition or visibility so one partition's updates never leak into another's
   * history; each agent then keeps its own live memory in its system prompt.
   */
  const keepLiveMemory = peerAgents.some((other) => !matchesPrimaryMemory(other));

  const reusedAnchor =
    current?.isCreatedByUser === true && current.messageId === reusedUserMessage?.id
      ? (current.contextAnchor ?? reusedUserMessage?.contextAnchor)
      : current?.contextAnchor;
  const resolvedMessages =
    reusedAnchor !== current?.contextAnchor || repeated != null
      ? [
          ...messages.slice(0, index),
          {
            ...current,
            contextAnchor: reusedAnchor,
            ...(repeated != null && { contextUpdates: repeated }),
          },
          ...messages.slice(index + 1),
        ]
      : messages;
  const segment = findSegment(resolvedMessages);
  const storedAnchor =
    segment.carrier >= 0 ? resolvedMessages[segment.carrier].contextAnchor : conversationAnchor;
  const told = readTold(storedAnchor, resolvedMessages, segment);
  const toolGroups = await hydrateMissingMCPAccess(
    told,
    sampled,
    resolveMCPConfig,
    readers,
    req.user,
    db.getRoleByName,
  );

  const currentIndex = plansCurrent ? index : undefined;
  const plan = planTurnContext({
    messages: resolvedMessages,
    segment,
    conversationAnchor,
    currentIndex,
    regenerates,
    answers,
    snapshot: createSendSnapshot({
      agent,
      req,
      memories: keepLiveMemory ? undefined : memories,
      toolGroups,
    }),
  });

  if (plan.reset != null) {
    logger.debug('[turnContext] The prompt starts over', { conversationId, reasons: plan.reset });
  }

  const conversationAgents = new Set<object>([agent, ...peerAgents]);
  const { carrier } = plan.segment;
  const carrierId = carrier >= 0 ? resolvedMessages[carrier].messageId : undefined;
  const windowBudget = maxContextTokens ?? agent.maxContextTokens;
  const summarization = agent.summarization ?? req.config?.summarization;
  /** Another agent of the run may not be given the parts that hold the results. */
  const resultLimit =
    peerAgents.length === 0
      ? readResultLimit(agent, resolvedMessages, summarization, windowBudget)
      : 0;
  plan.tellAnswers(resultLimit);
  const pin: TurnContextPin = {
    messageId: carrierId ?? null,
    withheld: [...plan.withheld],
    ...(plan.opened && { anchor: plan.anchor }),
    ...(keepLiveMemory && { keepLiveMemory: true }),
    /** Read when the pause stores the pin, after the history pass rendered the branch. */
    get dispatch() {
      return plan.dispatch || undefined;
    },
  };
  return {
    plan,
    ledger: {
      segment: plan.segment,
      deferredIndex: deferCurrent ? currentIndex : undefined,
      setRetrievedContext: plan.setRetrievedContext,
      previewLines: (message, i) =>
        plan.previewLines(
          i === index && repeated != null ? { ...message, contextUpdates: repeated } : message,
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
        const toolChars = plan.anchor.reduce(
          (total, { key, value }) => total + (isToolGroupKey(key) ? (value?.length ?? 0) : 0),
          0,
        );
        let tokens = instructionTokens + Math.ceil(toolChars / 4);
        for (let i = plan.segment.visibleFrom; i < messages.length; i++) {
          tokens += counts[i] ?? 0;
        }
        plan.setRetainedFrom(
          computeRetainedFrom({
            messagesLength: messages.length,
            visibleFrom: plan.segment.visibleFrom,
            counts,
            maxContextTokens: windowBudget,
            reserveRatio,
            instructionTokens,
          }),
        );
        /** Told early, so that a run which outgrows its context has them beside its question. */
        plan.tellAnswers(
          sends && isHalfFull(tokens, summarization, windowBudget) ? 0 : resultLimit,
        );
      },
      lines: (message, i) => {
        const lines = plan.lines(
          i === index && repeated != null ? { ...message, contextUpdates: repeated } : message,
          i,
        );
        if (plan.hasMemoryUpdates) {
          pin.hasMemoryUpdates = true;
          pin.memoryUpdates = [...plan.memoryUpdateTexts];
        }
        if (plan.updates.length > 0) {
          pin.updates = plan.updates;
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
    tools: plan.planTools,
    conversationAgents,
    keepLiveMemory,
    sharesMemory: (other) =>
      !keepLiveMemory &&
      other !== agent &&
      conversationAgents.has(other) &&
      matchesPrimaryMemory(other),
  };
}

/** What `scopeRunContext` reads of a resumed turn context. */
interface RunScope {
  primary?: RunAgent;
  agent?: RunAgent;
  tools?: () => ToolPlan | undefined;
}

/**
 * The request-scoped system tail context of one agent: with a turn context the sent message
 * carries the retrieved context for every agent that reads the conversation, a handoff
 * target sharing the primary agent's memory reads the anchored copy, and a primary agent with
 * a tool plan gets its MCP server instructions from the anchor (`applyTurnContext`).
 */
export function scopeRunContext(
  turnContext: TurnContext | RunScope | undefined,
  agent: RunAgent,
  runContext: AgentRunContext,
): AgentRunContext {
  if (turnContext == null) {
    return runContext;
  }
  const primary = turnContext.primary ?? ('agent' in turnContext ? turnContext.agent : undefined);
  const plan = agent === primary ? turnContext.tools?.() : undefined;
  const mcpServers =
    plan != null
      ? (runContext.mcpServers ?? extractMCPServers(agent as AgentWithTools)).filter(
          (server) => !plan.mcpServers.has(normalizeServerName(server)),
        )
      : undefined;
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
  applyTurnContext(turnContext.primary, {
    block: plan.block,
    keepLiveMemory: turnContext.keepLiveMemory,
    tools: turnContext.tools(),
  });
  plan.memoryTexts.forEach((text) => sinks.memories?.add(text));
  plan.ragTexts.forEach((text) => sinks.files?.add(text));
  for (const agent of turnContext.conversationAgents) {
    if (turnContext.sharesMemory(agent as RunAgent)) {
      applyTurnMemoryToAgent(agent as RunAgent, plan);
    }
  }
}

/**
 * Builds the local `tool_search` tool for a run, forwarding the turn's dispatcher policy
 * when present so found tools stay deferred and carry their schemas in search results.
 */
export function createLocalToolSearch<T>(
  createToolSearch: (config: {
    mode: 'local';
    toolRegistry: LCToolRegistry;
    toolDispatch?: ToolDispatchOptions;
  }) => T,
  {
    toolRegistry,
    toolDispatch,
  }: {
    toolRegistry: LCToolRegistry;
    toolDispatch?: ToolDispatchOptions | null;
  },
): T {
  return createToolSearch({
    mode: 'local',
    toolRegistry,
    ...(toolDispatch != null && { toolDispatch }),
  });
}

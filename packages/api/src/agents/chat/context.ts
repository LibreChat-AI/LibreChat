import { logger } from '@librechat/data-schemas';
import { Permissions, PermissionTypes } from 'librechat-data-provider';
import type { AllMethods, FormattedMemoriesResult } from '@librechat/data-schemas';
import type { TurnContext, TurnContextHolder } from '../turnContext/prepare';
import type { ResumedTurnContext, ResumeDb } from '../turnContext/resume';
import type { RunInstructions } from '../instructions/run';
import type { MCPAccessSource } from '~/mcp/instructions';
import type { TurnContextPin } from '../turnContext/pin';
import type { AgentWithTools } from '../context';
import type { AgentMemories } from './memories';
import type { ResumeSearch } from './search';
import type { TurnCaller } from '../scope';
import { agentHasInlineMemoryTools, getMemoryAgentId, getRequestMemories } from '../memory';
import { applyTurnContext, applyTurnMemoryToAgent } from '../turnContext/anchor';
import { scopeRunContext as scopeTurnRunContext } from '../turnContext/prepare';
import { assertModelBoundContent } from '~/middleware/modelBoundContent';
import { allowsAssistantSideEffects } from '~/protection/assistant';
import { prepareResumedTurnContext } from '../turnContext/resume';
import { normalizeAdditionalInstructions } from '../systemParts';
import { reportLocatorTraversalFailure } from '~/app/metrics';
import { completeInstructions } from '../instructions/run';
import { getSafeErrorMetadata } from '~/utils/errors';
import { checkAccess } from '~/middleware/access';
import { applyContextToAgent } from '../context';
import { createMemoryReader } from './memories';
import { getMessageFilterPii } from '../policy';
import { isMemoryAgentEnabled } from '~/memory';
import { readResumeSearch } from './search';

type MemoryDeps = Pick<AllMethods, 'getRoleByName' | 'getUserMemories' | 'getFormattedMemories'>;

interface ResumeContextInput
  extends MemoryDeps,
    Partial<ResumeDb>,
    Pick<RunInstructions, 'mcpManager' | 'resolveMCPConfig'> {
  req: TurnCaller;
  /** The run's first agent. */
  primary: AgentWithTools;
  /** Pinned turn context of a paused `stableContext` turn, when pre-resolved by caller. */
  resumedTurnContext?: Promise<ResumedTurnContext | undefined>;
  /** Conversation id and pause pin used to prepare the resumed turn context when not pre-resolved. */
  conversationId?: string;
  turnContextPin?: TurnContextPin | null;
  /** Top-level graph agents reading the conversation (primary + handoff targets, not isolated subagents). */
  conversationAgents?: Iterable<object>;
  /** MCP registry (or lazy getter) used to check hidden and accessible servers for anchored tool groups. */
  mcpRegistry?: MCPAccessSource;
  getMCPRegistry?: () => MCPAccessSource;
  /** The turn's files, for a chat whose prompt carried the text found in them. */
  search?: ResumeSearch;
  /** Client target whose `pendingContextAnchor` tracks the resumed segment anchor. */
  target?: Pick<TurnContextHolder, 'pendingContextAnchor'>;
}

/** Whether the caller is currently permitted and configured to use memories on resume. */
export async function canUseResumeMemories({
  req,
  getRoleByName,
}: Pick<ResumeContextInput, 'req' | 'getRoleByName'>): Promise<boolean> {
  const { user, config } = req;
  if (!user || !config?.memory || config.memory.disabled === true) return false;
  if (!allowsAssistantSideEffects(config, user.personalization?.memories)) return false;
  return checkAccess({
    user,
    permissionType: PermissionTypes.MEMORIES,
    permissions: [Permissions.USE],
    getRoleByName,
  });
}

/** The memories of the run's first agent, when the person may use memories and has them on. */
async function loadMemories({
  req,
  primary,
  getRoleByName,
  getFormattedMemories,
}: ResumeContextInput): Promise<FormattedMemoriesResult | undefined> {
  if (!(await canUseResumeMemories({ req, getRoleByName })) || !req.user) return undefined;
  try {
    const agentId = getMemoryAgentId(primary);
    return await getRequestMemories({ req, userId: req.user.id, agentId, getFormattedMemories });
  } catch (error) {
    logger.error('[resume] Error loading memories', getSafeErrorMetadata(error));
    return undefined;
  }
}

/** Completes the instructions of the agents of a chat run. */
export interface ChatContext {
  /** Returns the memories that the content filter still has to check. */
  complete: (agent: AgentWithTools, files?: string) => Promise<AgentMemories['contents']>;
  /** Also refuses the run when the content filter does not allow them. */
  admit: (agent: AgentWithTools, files?: string) => Promise<void>;
}

export function createChatContext({
  req,
  turnContext,
  scopeRunContext,
  ...instructions
}: { req: TurnCaller; turnContext?: TurnContext } & Pick<
  RunInstructions,
  'shared' | 'readMemories' | 'scopeRunContext' | 'mcpManager' | 'resolveMCPConfig'
>): ChatContext {
  const scoped =
    scopeRunContext ??
    (turnContext == null
      ? undefined
      : (agent: AgentWithTools, runContext: Parameters<typeof scopeTurnRunContext>[2]) =>
          scopeTurnRunContext(turnContext, agent, runContext));
  const complete: ChatContext['complete'] = (agent, files) => {
    agent.instructions = agent.instructions?.trim() || undefined;
    normalizeAdditionalInstructions(agent);
    return completeInstructions(agent, files, {
      ...instructions,
      scopeRunContext: scoped,
      logger,
      user: req.user,
    });
  };
  return {
    complete,
    admit: async (agent, files) => {
      const memories = await complete(agent, files);
      assertModelBoundContent({
        onTraversalFailure: reportLocatorTraversalFailure,
        filters: req.config?.filters,
        legacyPii: getMessageFilterPii(req.config),
        agents: [agent],
        memories,
        files: [files, instructions.shared].filter((text) => text != null && text !== ''),
      });
    },
  };
}

/**
 * Completes the instructions of each agent of a chat run that goes on after a pause, as they were
 * before it. Memories start loading right away.
 */
export function createResumeContext(input: ResumeContextInput): ChatContext['admit'] {
  const {
    req,
    primary,
    mcpManager,
    resolveMCPConfig,
    conversationId,
    turnContextPin,
    conversationAgents,
    getConvoContextAnchor,
    getMessages,
    getRoleByName,
    target,
  } = input;
  const resumedTurnContext =
    input.resumedTurnContext ??
    prepareResumedTurnContext({
      req,
      agent: primary,
      conversationId,
      pin: turnContextPin,
      db: { getConvoContextAnchor, getMessages },
      resolveMCPConfig,
      readers: { mcpManager, mcpRegistry: input.mcpRegistry, getMCPRegistry: input.getMCPRegistry },
      canUseMemories: () => canUseResumeMemories({ req, getRoleByName }),
      onTraversalFailure: reportLocatorTraversalFailure,
    });
  /** Awaited when applying to the primary agent; avoid unhandled rejections before then. */
  void resumedTurnContext?.catch(() => {});
  let convoAgents: ReadonlySet<object> | undefined;
  if (conversationAgents instanceof Set) {
    convoAgents = conversationAgents;
  } else if (conversationAgents != null) {
    convoAgents = new Set(conversationAgents);
  }
  const memoryAgentEnabled = isMemoryAgentEnabled(req.config?.memory);
  const startReading = () => {
    const pending = loadMemories(input).then((memories) =>
      createMemoryReader({ ...input, memories }),
    );
    /** It is awaited with the first agent, and may fail before that. */
    pending.catch(() => undefined);
    return pending;
  };
  let reading = resumedTurnContext == null ? startReading() : undefined;
  const getReader = () => (reading ??= startReading());
  const sharesPrimaryMemory = (agent: AgentWithTools) =>
    agent !== primary &&
    (convoAgents?.has(agent) ?? false) &&
    (memoryAgentEnabled || agentHasInlineMemoryTools(agent)) &&
    getMemoryAgentId(agent) === getMemoryAgentId(primary) &&
    agentHasInlineMemoryTools(agent) === agentHasInlineMemoryTools(primary);
  const startSearching = () =>
    input.search ? readResumeSearch(req, input.search, conversationId) : undefined;
  let searching = resumedTurnContext == null ? startSearching() : undefined;
  /** With a pinned turn context the checkpointed user message carries the text already. */
  const getShared = (agent: AgentWithTools, pinned: boolean) =>
    pinned && convoAgents?.has(agent) ? undefined : (searching ??= startSearching());
  const liveAdmit = (shared: string | undefined) =>
    createChatContext({
      req,
      shared,
      mcpManager,
      resolveMCPConfig,
      readMemories: async (agent) => (await getReader())(agent),
    }).admit;

  return async (agent, files) => {
    const resumed = resumedTurnContext == null ? undefined : await resumedTurnContext;
    if (agent === primary && target != null) {
      target.pendingContextAnchor = resumed?.pending;
    }
    if (
      resumed != null &&
      (agent === primary || (resumed.keepLiveMemory !== true && sharesPrimaryMemory(agent)))
    ) {
      agent.instructions = agent.instructions?.trim() || undefined;
      normalizeAdditionalInstructions(agent);
      const liveMemory =
        agent === primary && resumed.keepLiveMemory === true
          ? await (
              await getReader()
            )(agent)
          : undefined;
      await applyContextToAgent({
        agent,
        logger,
        mcpManager,
        resolveMCPConfig,
        user: req.user,
        agentId: agent.id,
        runContext: scopeTurnRunContext(resumed, agent, {
          agentFiles: files,
          ...(liveMemory?.context ? { memory: liveMemory.context } : {}),
        }),
      });
      if (agent === primary) {
        applyTurnContext(agent, {
          block: resumed.block,
          keepLiveMemory: resumed.keepLiveMemory,
          tools: resumed.tools?.(),
        });
      } else {
        applyTurnMemoryToAgent(agent, resumed);
      }
      assertModelBoundContent({
        onTraversalFailure: reportLocatorTraversalFailure,
        filters: req.config?.filters,
        legacyPii: getMessageFilterPii(req.config),
        agents: [agent],
        memories: [...resumed.memoryTexts, ...(liveMemory?.contents ?? [])],
        files: files ? [files] : [],
      });
      return;
    }
    return liveAdmit(await getShared(agent, resumed != null))(agent, files);
  };
}

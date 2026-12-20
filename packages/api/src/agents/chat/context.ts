import { logger } from '@librechat/data-schemas';
import { Permissions, PermissionTypes } from 'librechat-data-provider';
import type { AllMethods, FormattedMemoriesResult } from '@librechat/data-schemas';
import type { ResumedTurnContext } from '../turnContext/resume';
import type { RunInstructions } from '../instructions/run';
import type { AgentWithTools } from '../context';
import type { AgentMemories } from './memories';
import type { TurnCaller } from '../scope';
import { agentHasInlineMemoryTools, getMemoryAgentId, getRequestMemories } from '../memory';
import { applyTurnContext, applyTurnMemoryToAgent } from '../turnContext/anchor';
import { assertModelBoundContent } from '~/middleware/modelBoundContent';
import { allowsAssistantSideEffects } from '~/protection/assistant';
import { normalizeAdditionalInstructions } from '../systemParts';
import { reportLocatorTraversalFailure } from '~/app/metrics';
import { completeInstructions } from '../instructions/run';
import { getSafeErrorMetadata } from '~/utils/errors';
import { checkAccess } from '~/middleware/access';
import { applyContextToAgent } from '../context';
import { createMemoryReader } from './memories';
import { getMessageFilterPii } from '../policy';
import { isMemoryAgentEnabled } from '~/memory';

type MemoryDeps = Pick<AllMethods, 'getRoleByName' | 'getUserMemories' | 'getFormattedMemories'>;

interface ResumeContextInput
  extends MemoryDeps,
    Pick<RunInstructions, 'mcpManager' | 'resolveMCPConfig'> {
  req: TurnCaller;
  /** The run's first agent. */
  primary: AgentWithTools;
  /** Pinned turn context of a paused `stableContext` turn, when present. */
  resumedTurnContext?: Promise<ResumedTurnContext | undefined>;
  /** Top-level graph agents reading the conversation (primary + handoff targets, not isolated subagents). */
  conversationAgents?: ReadonlySet<object>;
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
  ...instructions
}: { req: TurnCaller } & Pick<
  RunInstructions,
  'shared' | 'readMemories' | 'scopeRunContext' | 'mcpManager' | 'resolveMCPConfig'
>): ChatContext {
  const complete: ChatContext['complete'] = (agent, files) => {
    agent.instructions = agent.instructions?.trim() || undefined;
    normalizeAdditionalInstructions(agent);
    return completeInstructions(agent, files, { ...instructions, logger, user: req.user });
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
        files: files ? [files] : [],
      });
    },
  };
}

/**
 * Completes the instructions of each agent of a chat run that goes on after a pause, as they were
 * before it. Memories start loading right away.
 */
export function createResumeContext(input: ResumeContextInput): ChatContext['admit'] {
  const { req, primary, mcpManager, resolveMCPConfig, resumedTurnContext, conversationAgents } =
    input;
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
    (conversationAgents?.has(agent) ?? false) &&
    (memoryAgentEnabled || agentHasInlineMemoryTools(agent)) &&
    getMemoryAgentId(agent) === getMemoryAgentId(primary) &&
    agentHasInlineMemoryTools(agent) === agentHasInlineMemoryTools(primary);
  const liveAdmit = createChatContext({
    req,
    mcpManager,
    resolveMCPConfig,
    readMemories: async (agent) => (await getReader())(agent),
  }).admit;

  return async (agent, files) => {
    const resumed = resumedTurnContext == null ? undefined : await resumedTurnContext;
    if (resumed != null && (agent === primary || sharesPrimaryMemory(agent))) {
      agent.instructions = agent.instructions?.trim() || undefined;
      normalizeAdditionalInstructions(agent);
      await applyContextToAgent({
        agent,
        logger,
        mcpManager,
        resolveMCPConfig,
        user: req.user,
        agentId: agent.id,
        runContext: { agentFiles: files },
      });
      if (agent === primary) {
        applyTurnContext(agent, resumed);
      } else {
        applyTurnMemoryToAgent(agent, resumed);
      }
      assertModelBoundContent({
        onTraversalFailure: reportLocatorTraversalFailure,
        filters: req.config?.filters,
        legacyPii: getMessageFilterPii(req.config),
        agents: [agent],
        memories: resumed.memoryTexts,
        files: files ? [files] : [],
      });
      return;
    }
    return liveAdmit(agent, files);
  };
}

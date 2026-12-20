import { logger } from '@librechat/data-schemas';
import { Permissions, PermissionTypes } from 'librechat-data-provider';
import type { AllMethods, FormattedMemoriesResult } from '@librechat/data-schemas';
import type { RunInstructions } from '../instructions/run';
import type { AgentWithTools } from '../context';
import type { AgentMemories } from './memories';
import type { TurnCaller } from '../scope';
import { assertModelBoundContent } from '~/middleware/modelBoundContent';
import { allowsAssistantSideEffects } from '~/protection/assistant';
import { getMemoryAgentId, getRequestMemories } from '../memory';
import { normalizeAdditionalInstructions } from '../systemParts';
import { reportLocatorTraversalFailure } from '~/app/metrics';
import { completeInstructions } from '../instructions/run';
import { getSafeErrorMetadata } from '~/utils/errors';
import { checkAccess } from '~/middleware/access';
import { createMemoryReader } from './memories';
import { getMessageFilterPii } from '../policy';

type MemoryDeps = Pick<AllMethods, 'getRoleByName' | 'getUserMemories' | 'getFormattedMemories'>;

interface ResumeContextInput
  extends MemoryDeps,
    Pick<RunInstructions, 'mcpManager' | 'resolveMCPConfig'> {
  req: TurnCaller;
  /** The run's first agent. */
  primary: AgentWithTools;
}

/** The memories of the run's first agent, when the person may use memories and has them on. */
async function loadMemories({
  req,
  primary,
  getRoleByName,
  getFormattedMemories,
}: ResumeContextInput): Promise<FormattedMemoriesResult | undefined> {
  const { user, config } = req;
  if (!user || !config?.memory || config.memory.disabled === true) return undefined;
  if (!allowsAssistantSideEffects(config, user.personalization?.memories)) return undefined;
  const allowed = await checkAccess({
    user,
    permissionType: PermissionTypes.MEMORIES,
    permissions: [Permissions.USE],
    getRoleByName,
  });
  if (!allowed) return undefined;
  try {
    const agentId = getMemoryAgentId(primary);
    return await getRequestMemories({ req, userId: user.id, agentId, getFormattedMemories });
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
  'shared' | 'readMemories' | 'mcpManager' | 'resolveMCPConfig'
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
  const { req, mcpManager, resolveMCPConfig } = input;
  const reading = loadMemories(input).then((memories) =>
    createMemoryReader({ ...input, memories }),
  );
  /** It is awaited with the first agent, and may fail before that. */
  reading.catch(() => undefined);
  return createChatContext({
    req,
    mcpManager,
    resolveMCPConfig,
    readMemories: async (agent) => (await reading)(agent),
  }).admit;
}

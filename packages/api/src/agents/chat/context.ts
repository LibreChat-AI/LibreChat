import { logger } from '@librechat/data-schemas';
import { Permissions, PermissionTypes } from 'librechat-data-provider';
import type { AllMethods, FormattedMemoriesResult } from '@librechat/data-schemas';
import type { AgentWithTools } from '../context';
import type { TurnCaller } from '../scope';
import { assertModelBoundContent } from '~/middleware/modelBoundContent';
import { allowsAssistantSideEffects } from '~/protection/assistant';
import { getMemoryAgentId, getRequestMemories } from '../memory';
import { reportLocatorTraversalFailure } from '~/app/metrics';
import { getSafeErrorMetadata } from '~/utils/errors';
import { checkAccess } from '~/middleware/access';
import { applyContextToAgent } from '../context';
import { createMemoryReader } from './memories';
import { getMessageFilterPii } from '../policy';

type MemoryDeps = Pick<AllMethods, 'getRoleByName' | 'getUserMemories' | 'getFormattedMemories'>;

interface ResumeContextInput
  extends MemoryDeps,
    Pick<Parameters<typeof applyContextToAgent>[0], 'mcpManager' | 'resolveMCPConfig'> {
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

/**
 * Completes the instructions of each agent of a chat run that goes on after a pause, as they were
 * before it: with what the agent may know about the person, and the text of its files. Refuses the
 * run when the content filter does not allow them. Memories start loading right away.
 */
export function createResumeContext(
  input: ResumeContextInput,
): (agent: AgentWithTools, files?: string) => Promise<void> {
  const { req, mcpManager, resolveMCPConfig } = input;
  const reading = loadMemories(input).then((memories) =>
    createMemoryReader({ ...input, memories }),
  );
  /** It is awaited with the first agent, and may fail before that. */
  reading.catch(() => undefined);

  return async (agent, files) => {
    const readMemories = await reading;
    const { context, contents } = await readMemories(agent);
    agent.instructions = agent.instructions?.trim() || undefined;
    agent.additional_instructions = agent.additional_instructions?.trim() || undefined;
    await applyContextToAgent({
      agent,
      logger,
      mcpManager,
      resolveMCPConfig,
      user: req.user,
      agentId: agent.id,
      sharedRunContext: [context, files].filter(Boolean).join('\n\n'),
    });
    assertModelBoundContent({
      onTraversalFailure: reportLocatorTraversalFailure,
      filters: req.config?.filters,
      legacyPii: getMessageFilterPii(req.config),
      agents: [agent],
      memories: contents,
      files: files ? [files] : [],
    });
  };
}

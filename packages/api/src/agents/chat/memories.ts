import { logger } from '@librechat/data-schemas';
import { hasActivePiiPatterns } from 'librechat-data-provider';
import type { FormattedMemoriesResult, MemoryMethods } from '@librechat/data-schemas';
import type { TurnCaller } from '../scope';
import {
  getMemoryAgentId,
  getRequestMemories,
  formatMemoryContext,
  agentHasInlineMemoryTools,
} from '../memory';
import { getSafeErrorMetadata } from '~/utils/errors';
import { isMemoryAgentEnabled } from '~/memory';

type MemoryAgent = Parameters<typeof agentHasInlineMemoryTools>[0];
type MemoryEntries = Awaited<ReturnType<MemoryMethods['getUserMemories']>>;
type LoadedMemories = Pick<FormattedMemoriesResult, 'withKeys' | 'withoutKeys'>;

/** What one agent of a run is told about the person. */
export interface AgentMemories {
  /** The text for its instructions. */
  context?: string;
  /** What the content filter has to check before a model may see the text. */
  contents: (MemoryEntries[number] | string)[];
}

/**
 * Reads what each agent of a chat run is told about the person: before its first model call, and
 * again when the run goes on after a pause. An agent that can change memories sees their keys. The
 * run's first agent sees the values without them, and the others do when a memory agent is set up.
 */
export function createMemoryReader({
  req,
  primary,
  memories,
  getUserMemories,
  getFormattedMemories,
}: {
  req: TurnCaller;
  /** The run's first agent, whose `memories` are loaded already. */
  primary: MemoryAgent;
  /** Missing when the person may not use memories or has turned them off: no agent sees any. */
  memories?: LoadedMemories;
} & Pick<MemoryMethods, 'getUserMemories' | 'getFormattedMemories'>): (
  agent: MemoryAgent,
) => Promise<AgentMemories> {
  const userId = `${req.user?.id}`;
  const primaryId = primary?.id;
  const loaded = getMemoryAgentId(primary);
  const extracts = isMemoryAgentEnabled(req.config?.memory);
  const filtered = hasActivePiiPatterns(req.config?.filters?.memories?.pii);
  const entries = new Map<string | undefined, Promise<MemoryEntries>>();

  const read = async (agentId?: string): Promise<LoadedMemories | undefined> => {
    if (!memories || agentId === loaded) return memories;
    try {
      return await getRequestMemories({ req, userId, agentId, getFormattedMemories });
    } catch (error) {
      logger.error('[AgentClient] Error loading partition memories', getSafeErrorMetadata(error));
      return undefined;
    }
  };

  const readEntries = (agentId?: string): Promise<MemoryEntries> => {
    const pending = entries.get(agentId) ?? getUserMemories({ userId, agentId });
    entries.set(agentId, pending);
    return pending;
  };

  return async (agent) => {
    const edits = agentHasInlineMemoryTools(agent);
    if (agent?.id !== primaryId && !extracts && !edits) return { contents: [] };
    const agentId = getMemoryAgentId(agent);
    const found = await read(agentId);
    if (!found) return { contents: [] };
    const contents: AgentMemories['contents'] = filtered ? [...(await readEntries(agentId))] : [];
    /** The text itself is checked as well, in case the entries could not be read. */
    if (found.withoutKeys) contents.push(found.withoutKeys);
    return {
      context: formatMemoryContext(edits ? found.withKeys : found.withoutKeys, {
        announceEmpty: edits || extracts,
      }),
      contents,
    };
  };
}

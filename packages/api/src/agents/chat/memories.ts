import { logger } from '@librechat/data-schemas';
import { hasActivePiiPatterns } from 'librechat-data-provider';
import type { FormattedMemoriesResult, MemoryMethods } from '@librechat/data-schemas';
import type { MemoryRun } from '../memory';
import type { TurnCaller } from '../scope';
import {
  getMemoryAgentId,
  getRequestMemories,
  formatMemoryContext,
  getMemoryAccess,
} from '../memory';
import { getSafeErrorMetadata } from '~/utils/errors';
import { isMemoryAgentEnabled } from '~/memory';
import { readMemoryReader } from './state';

type MemoryAgent = Parameters<typeof getMemoryAccess>[0];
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
 * Reads what each agent of a run is told about the person: before its first model call, and again
 * when the run goes on after a pause. `getMemoryAccess` says which agent is told any; one that can
 * change memories also sees their keys.
 */
export function createMemoryReader({
  req,
  primary,
  memories,
  allowed = memories != null,
  reader = readMemoryReader(req),
  getUserMemories,
  getFormattedMemories,
}: {
  req: TurnCaller;
  /** The run's first agent. */
  primary: MemoryAgent;
  /** The ones of the first agent, if they are loaded already. */
  memories?: LoadedMemories;
  /** Whether the person may use memories and has them on. If not, no agent sees any. */
  allowed?: boolean;
} & Partial<Pick<MemoryRun, 'reader'>> &
  Pick<MemoryMethods, 'getUserMemories' | 'getFormattedMemories'>): (
  agent: MemoryAgent,
) => Promise<AgentMemories> {
  const userId = `${req.user?.id}`;
  const primaryId = primary?.id;
  const loaded = getMemoryAgentId(primary);
  const extracts = isMemoryAgentEnabled(req.config?.memory);
  const filtered = hasActivePiiPatterns(req.config?.filters?.memories?.pii);
  const entries = new Map<string | undefined, Promise<MemoryEntries>>();

  const read = async (agentId?: string): Promise<LoadedMemories | undefined> => {
    if (memories && agentId === loaded) return memories;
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
    const access = getMemoryAccess(agent, { first: agent?.id === primaryId, extracts, reader });
    if (!allowed || access === 'none') return { contents: [] };
    const edits = access === 'edit';
    const agentId = getMemoryAgentId(agent);
    const checked = filtered ? readEntries(agentId) : undefined;
    /** Started beside the other read. A failure counts below, where the entries are needed. */
    checked?.catch(() => undefined);
    const found = await read(agentId);
    if (!found) return { contents: [] };
    const contents: AgentMemories['contents'] = checked ? [...(await checked)] : [];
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

/** Whether the automatic memory step runs after a turn of the run's first agent. */
export function runsMemoryStep(req: TurnCaller, primary: MemoryAgent): boolean {
  const run = { first: true, reader: readMemoryReader(req) };
  return isMemoryAgentEnabled(req.config?.memory) && getMemoryAccess(primary, run) !== 'none';
}

/** The memories one pool showed to the agents of a run. */
export type MemorySnapshot = { scope: string } & Partial<LoadedMemories>;

/**
 * The memories that the agents of a run are told, one entry for each pool. A run that was started
 * by an event goes on only while they are the same.
 */
export async function readMemorySnapshots({
  req,
  agents,
  primary,
  memories,
  getFormattedMemories,
}: {
  req: TurnCaller;
  agents: MemoryAgent[];
  /** The run's first agent. */
  primary: MemoryAgent;
  /** The ones of the first agent; left out when the person may not use memories. */
  memories?: Partial<LoadedMemories>;
} & Pick<MemoryMethods, 'getFormattedMemories'>): Promise<MemorySnapshot[]> {
  if (!memories) return [];
  const userId = `${req.user?.id}`;
  const loaded = getMemoryAgentId(primary);
  const reader = readMemoryReader(req);
  const told = [primary, ...agents].filter(
    (agent) => getMemoryAccess(agent, { first: agent === primary, reader }) !== 'none',
  );
  const pools = [...new Set(told.map((agent) => getMemoryAgentId(agent)))];
  const snapshots = await Promise.all(
    pools.map(async (agentId) => {
      const { withKeys, withoutKeys } =
        agentId === loaded
          ? memories
          : await getRequestMemories({ req, userId, agentId, getFormattedMemories });
      return {
        scope: agentId || 'shared',
        ...(withKeys ? { withKeys } : {}),
        ...(withoutKeys ? { withoutKeys } : {}),
      };
    }),
  );
  return snapshots.sort((left, right) => left.scope.localeCompare(right.scope));
}

import type { AllMethods } from '@librechat/data-schemas';
import type { RunInstructions } from '../instructions/run';
import type { MemoryReader } from '../chat/state';
import type { TurnCaller } from '../scope';
import { getMemoryAccess, getMemoryAgentId, loadRequestMemories } from '../memory';
import { assertModelBoundContent } from '~/middleware/modelBoundContent';
import { createMemoryReader } from '../chat/memories';
import { isRunOfPerson } from '../responses/person';
import { canUseMemories } from '../chat/context';
import { isMemoryAgentEnabled } from '~/memory';

export type RemoteMemoryDb = Pick<
  AllMethods,
  'getRoleByName' | 'getUserMemories' | 'getFormattedMemories' | 'getAgentApiKeyById'
>;

/** Who the answer of a run is for, and whether its agents may be told about the person at all. */
export interface MemoryRights {
  reader: MemoryReader;
  allowed: boolean;
}

export interface RemoteMemories {
  /** What one agent is told about the person. */
  read: RunInstructions['readMemories'];
  rights: () => Promise<MemoryRights>;
  /** The memories of the run's first agent; nothing without the right to them. */
  load: () => ReturnType<typeof loadRequestMemories>;
}

/**
 * Reads what each agent of an API run is told about the person, by the rule of web chat. A memory
 * that the content filter does not allow refuses the run. Nothing is read for a run without any.
 */
export function openRemoteMemories(
  {
    req,
    primary,
    withheld,
  }: {
    req: TurnCaller;
    primary: Parameters<typeof getMemoryAccess>[0];
    /** Whether the request keeps memories out of the run. */
    withheld: boolean;
  },
  db: RemoteMemoryDb,
): RemoteMemories {
  const settle = async (): Promise<MemoryRights> => {
    const [allowed, ofPerson] = await Promise.all([
      !withheld && canUseMemories({ req, getRoleByName: db.getRoleByName }),
      isRunOfPerson(req, db),
    ]);
    return { allowed, reader: ofPerson ? 'person' : 'key' };
  };
  let settling: ReturnType<typeof settle> | undefined;
  const rights = () => (settling ??= settle());
  const open = async () => createMemoryReader({ ...db, req, primary, ...(await rights()) });
  let opening: ReturnType<typeof open> | undefined;
  const openReader = () => (opening ??= open());
  return {
    rights,
    async load() {
      const { allowed, reader } = await rights();
      const extracts = isMemoryAgentEnabled(req.config?.memory);
      if (!allowed || !req.user) return undefined;
      if (getMemoryAccess(primary, { first: true, extracts, reader }) === 'none') return undefined;
      /** The filter checks the stored entries. They are read beside the text, and `read` finds
       *  both, so that the first agent does not wait for one after the other. */
      const readAgent = await openReader();
      void readAgent(primary).catch(() => undefined);
      return loadRequestMemories({
        req,
        userId: `${req.user.id}`,
        agentId: getMemoryAgentId(primary),
        getFormattedMemories: db.getFormattedMemories,
      });
    },
    async read(agent) {
      if (withheld) return { contents: [] };
      const read = await openReader();
      const { context, contents } = await read(agent);
      assertModelBoundContent({ filters: req.config?.filters, memories: contents });
      return { context, contents: [] };
    },
  };
}

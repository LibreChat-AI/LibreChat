import type { AllMethods } from '@librechat/data-schemas';
import type { RunInstructions } from '../instructions/run';
import type { MemoryReader } from '../chat/state';
import type { AgentWithTools } from '../context';
import type { TurnCaller } from '../scope';
import { assertModelBoundContent } from '~/middleware/modelBoundContent';
import { getBackgroundResponseWorkerRecord } from '../responses/worker';
import { createMemoryReader } from '../chat/memories';
import { canUseMemories } from '../chat/context';

export type RemoteMemoryDb = Pick<
  AllMethods,
  'getRoleByName' | 'getUserMemories' | 'getFormattedMemories' | 'getAgentApiKeyById'
>;

/**
 * Who reads the answer of an API run. A key may serve other people than its owner, so it counts as
 * a stranger. The one the server makes for a single message of a channel stands for the person who
 * wrote it. Any caller can choose a name like the one of such a run, so the key itself is read.
 */
async function resolveReader(req: object, db: RemoteMemoryDb): Promise<MemoryReader> {
  const record = getBackgroundResponseWorkerRecord(req);
  if (!record?.sourceKeyId || !record.requestKey?.startsWith('channel:')) return 'key';
  const key = await db.getAgentApiKeyById(record.sourceKeyId, record.userId);
  return key?.binding?.kind === 'channel_run' ? 'person' : 'key';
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
    primary: Pick<AgentWithTools, 'id'>;
    /** Whether the request keeps memories out of the run. */
    withheld: boolean;
  },
  db: RemoteMemoryDb,
): RunInstructions['readMemories'] {
  const open = async () => {
    const [allowed, reader] = await Promise.all([
      canUseMemories({ req, getRoleByName: db.getRoleByName }),
      resolveReader(req, db),
    ]);
    return createMemoryReader({ ...db, req, primary, allowed, reader });
  };
  let opening: ReturnType<typeof open> | undefined;
  return async (agent) => {
    if (withheld) return { contents: [] };
    const read = await (opening ??= open());
    const { context, contents } = await read(agent);
    assertModelBoundContent({ filters: req.config?.filters, memories: contents });
    return { context, contents: [] };
  };
}

import type { AllMethods } from '@librechat/data-schemas';
import type { RunInstructions } from '../instructions/run';
import type { MemoryReader } from '../chat/state';
import type { AgentWithTools } from '../context';
import type { TurnCaller } from '../scope';
import { assertModelBoundContent } from '~/middleware/modelBoundContent';
import { createMemoryReader } from '../chat/memories';
import { isRunOfPerson } from '../responses/person';
import { canUseMemories } from '../chat/context';

export type RemoteMemoryDb = Pick<
  AllMethods,
  'getRoleByName' | 'getUserMemories' | 'getFormattedMemories' | 'getAgentApiKeyById'
>;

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
    const [allowed, ofPerson] = await Promise.all([
      canUseMemories({ req, getRoleByName: db.getRoleByName }),
      isRunOfPerson(req, db),
    ]);
    const reader: MemoryReader = ofPerson ? 'person' : 'key';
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

import { FileContext, isEphemeralAgentId } from 'librechat-data-provider';
import type { IAgent } from '@librechat/data-schemas';
import type { TFile } from 'librechat-data-provider';
import type { AgentFileAccessDeps, FileAccessAgent } from '../access';
import { filterViewableAgents } from '../access';

export type EntityFile = Pick<TFile, 'file_id' | 'filename' | 'context' | 'metadata'>;

type FileSearchAgent = FileAccessAgent & Pick<IAgent, 'id' | 'tool_resources'>;

export interface EntityResolverDeps extends Pick<AgentFileAccessDeps, 'getResourcePermissionsMap'> {
  getAgents: (
    filter: { 'tool_resources.file_search.file_ids': { $in: string[] } },
    select: { id: 1; author: 1; 'tool_resources.file_search.file_ids': 1 },
  ) => Promise<FileSearchAgent[] | null>;
}

interface EntityResolverOptions extends EntityResolverDeps {
  user: { id: string; role?: string };
}

/**
 * Finds the agents whose File Search lists each file and that the user may view. Lookups
 * requested in the same tick share one agent read and one permission read. A failed read
 * rejects, so an outage is not mistaken for a file no agent lists.
 */
function createListingLookup({
  user,
  getAgents,
  getResourcePermissionsMap,
}: EntityResolverOptions) {
  let pending: { fileIds: Set<string>; listings: Promise<Map<string, string[]>> } | undefined;

  const load = async (fileIds: Set<string>): Promise<Map<string, string[]>> => {
    pending = undefined;
    const listings = new Map<string, string[]>();
    const agents = await getAgents(
      { 'tool_resources.file_search.file_ids': { $in: [...fileIds] } },
      { id: 1, author: 1, 'tool_resources.file_search.file_ids': 1 },
    );
    const viewable = await filterViewableAgents(user, agents ?? [], getResourcePermissionsMap);
    for (const agent of viewable) {
      for (const fileId of agent.tool_resources?.file_search?.file_ids ?? []) {
        if (fileIds.has(fileId)) {
          listings.set(fileId, [...(listings.get(fileId) ?? []), agent.id]);
        }
      }
    }
    return listings;
  };

  return async (fileId: string): Promise<string[]> => {
    if (!pending) {
      const fileIds = new Set<string>();
      pending = { fileIds, listings: Promise.resolve(fileIds).then(load) };
    }
    pending.fileIds.add(fileId);
    const listings = await pending.listings;
    return [...(listings.get(fileId) ?? [])].sort();
  };
}

/**
 * Yields the scopes to read a file's vectors in, in order: an agent id, or `undefined` for the
 * user's own. A file embedded into an agent's File Search has its vectors under the agent, so
 * outside that agent's chat they are found only by naming it.
 *
 * Naming an agent grants its scope to the request, so only an agent that lists the file now and
 * that the user may view is named. The entities recorded on the file grant nothing: they put the
 * agent known to hold the vectors first. When they record the user's own copy, that one comes
 * before all, and agents are looked up only if it had nothing.
 */
export function createEntityResolver(
  options: EntityResolverOptions,
): (file: EntityFile) => AsyncGenerator<string | undefined, void> {
  const listedBy = createListingLookup(options);

  return async function* (file) {
    const recorded = new Set(file.metadata?.embeddedEntities);
    const isAgentFile =
      file.context === FileContext.agents || [...recorded].some((id) => !isEphemeralAgentId(id));
    const ownFirst = !isAgentFile || recorded.has(options.user.id);
    if (ownFirst) {
      yield undefined;
    }
    if (!isAgentFile) {
      return;
    }
    const listed = await listedBy(file.file_id);
    yield* listed.filter((id) => recorded.has(id));
    yield* listed.filter((id) => !recorded.has(id));
    if (!ownFirst) {
      yield undefined;
    }
  };
}

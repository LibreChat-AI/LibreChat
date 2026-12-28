import {
  ResourceType,
  PermissionBits,
  AgentCapabilities,
  agentsEndpointSchema,
} from 'librechat-data-provider';
import type { AgentSubagentGraph } from 'librechat-data-provider';
import type { GetResourcePermissionsMap } from './instructions/access';
import { createAgentReferences, collectSubagentAgentIds } from './references';

const user = { id: 'user_1', role: 'USER' };
const endpoint = agentsEndpointSchema.parse({
  capabilities: [AgentCapabilities.subagents, AgentCapabilities.subagent_graphs],
  sdkRuntimes: {
    booking: { a2a: { card: 'https://booking.example/card.json' } },
    inside: { module: './runtime.cjs' },
    worker: { remote: { url: 'wss://worker.example/sdk', secret: 'secret' } },
  },
});

const team = (...members: string[]): AgentSubagentGraph => ({
  type: 'team',
  name: 'Team',
  description: 'Works together',
  agent_ids: members,
  edges: [],
  entry_agent_id: members[0],
  result_agent_id: members[0],
});

/** One agent of ours, one that the user may not view, and one on each kind of runtime. */
function setup() {
  const saved = [
    { _id: 'db_local', id: 'local' },
    ...Object.entries({
      remote: 'booking',
      module: 'inside',
      worker: 'worker',
      gone_runtime: 'x',
    }).map(([id, runtime]) => ({
      _id: `db_${id}`,
      id,
      sdk_runtime: { id: runtime, protocolVersion: 1 as const },
    })),
    { _id: 'db_private', id: 'private' },
  ];
  const getAgents = jest.fn(async (ids: string[]) => saved.filter(({ id }) => ids.includes(id)));
  const getResourcePermissionsMap = jest.fn<
    ReturnType<GetResourcePermissionsMap>,
    Parameters<GetResourcePermissionsMap>
  >(
    async () =>
      new Map(
        saved.map(({ _id, id }) => [
          _id,
          id === 'private' ? PermissionBits.EDIT : PermissionBits.VIEW,
        ]),
      ),
  );
  const references = createAgentReferences({ getAgents, getResourcePermissionsMap });
  return { references, getAgents, getResourcePermissionsMap };
}

describe('createAgentReferences', () => {
  it('tells missing, unauthorized and bound agents apart, with one read of each kind', async () => {
    const { references, getAgents, getResourcePermissionsMap } = setup();

    await expect(
      references.classify(['local', 'remote', 'private', 'gone', 'local'], user, endpoint),
    ).resolves.toEqual({
      missing: ['gone'],
      unauthorized: ['private'],
      runtime: ['remote'],
      a2a: ['remote'],
    });

    expect(getAgents.mock.calls).toEqual([[['local', 'remote', 'private', 'gone']]]);
    expect(getResourcePermissionsMap.mock.calls).toEqual([
      [
        {
          userId: 'user_1',
          role: 'USER',
          resourceType: ResourceType.AGENT,
          resourceIds: ['db_local', 'db_remote', 'db_private'],
        },
      ],
    ]);
  });

  it('reads nothing without ids, and no permissions when none is saved', async () => {
    const { references, getAgents, getResourcePermissionsMap } = setup();

    await expect(references.classify([], user)).resolves.toEqual({ missing: [], unauthorized: [] });
    expect(getAgents).not.toHaveBeenCalled();
    await expect(references.classify(['gone'], user)).resolves.toEqual({
      missing: ['gone'],
      unauthorized: [],
    });
    expect(getResourcePermissionsMap).not.toHaveBeenCalled();
  });

  it('reports a handoff to an agent on any runtime, and lets the new agent name itself', async () => {
    const { references } = setup();
    const edges = ['remote', 'module', 'worker'].map((to) => ({ from: 'new', to }));

    await expect(
      references.checkEdges({ edges, user, allowedMissingIds: new Set(['new']) }),
    ).resolves.toEqual({
      missing: [],
      unauthorized: [],
      runtime: ['remote', 'module', 'worker'],
    });
    await expect(references.checkEdges({ edges, user })).resolves.toMatchObject({
      missing: ['new'],
    });
  });

  it('allows a remote A2A agent as a subagent, but not in a team', async () => {
    const { references } = setup();
    const alone = { enabled: true, agent_ids: ['local', 'remote'] };
    const both = { ...alone, graphs: [team('local', 'remote')] };

    await expect(references.checkSubagents({ subagents: alone, user, endpoint })).resolves.toEqual({
      missing: [],
      unauthorized: [],
      runtime: [],
      team: [],
    });
    await expect(references.checkSubagents({ subagents: both, user, endpoint })).resolves.toEqual({
      missing: [],
      unauthorized: [],
      runtime: [],
      team: ['remote'],
    });
  });

  it.each(['module', 'worker', 'gone_runtime'])(
    'allows an agent on another runtime (%s) neither as a subagent nor in a team',
    async (id) => {
      const { references } = setup();
      const alone = { enabled: true, agent_ids: ['local', id] };
      const grouped = { enabled: true, graphs: [team('local', id)] };
      const none = { missing: [], unauthorized: [] };

      await expect(
        references.checkSubagents({ subagents: alone, user, endpoint }),
      ).resolves.toEqual({ ...none, runtime: [id], team: [] });
      await expect(
        references.checkSubagents({ subagents: grouped, user, endpoint }),
      ).resolves.toEqual({ ...none, runtime: [], team: [id] });
    },
  );

  it('checks no subagents where they are off', async () => {
    const { references, getAgents } = setup();
    const subagents = { enabled: true, agent_ids: ['gone'] };

    await expect(references.checkSubagents({ subagents, user })).resolves.toBeNull();
    await expect(
      references.checkSubagents({
        subagents: { ...subagents, enabled: false },
        user,
        endpoint,
      }),
    ).resolves.toBeNull();
    await expect(
      references.checkSubagents({ subagents: { enabled: true }, user, endpoint }),
    ).resolves.toBeNull();
    expect(getAgents).not.toHaveBeenCalled();
  });
});

describe('the agents of a subagent config', () => {
  it('includes the ends of the edges of a team', () => {
    const graph: AgentSubagentGraph = {
      ...team('a'),
      edges: [{ from: 'a', to: ['b', 'c'], edgeType: 'direct' }],
    };
    expect(collectSubagentAgentIds({ agent_ids: ['x'], graphs: [graph] })).toEqual([
      'x',
      'a',
      'b',
      'c',
    ]);
    expect(collectSubagentAgentIds(undefined)).toEqual([]);
  });
});

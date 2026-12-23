import { AgentCapabilities, PermissionBits, ResourceType } from 'librechat-data-provider';
import type { AgentSubagentGraph, SdkRuntimeBinding } from 'librechat-data-provider';
import type { GetResourcePermissionsMap } from './instructions/access';
import {
  createAgentReferences,
  selectRemoteTeamMembers,
  collectSubagentAgentIds,
} from './references';

const user = { id: 'user_1', role: 'USER' };
const capabilities = [AgentCapabilities.subagents];
const binding: SdkRuntimeBinding = { id: 'booking', protocolVersion: 1 };

const team = (...members: string[]): AgentSubagentGraph => ({
  type: 'team',
  name: 'Team',
  description: 'Works together',
  agent_ids: members,
  edges: [],
  entry_agent_id: members[0],
  result_agent_id: members[0],
});

/** Local, remote and private are saved; the user may not view the last one. */
function setup() {
  const saved = [
    { _id: 'db_local', id: 'local' },
    { _id: 'db_remote', id: 'remote', sdk_runtime: binding },
    { _id: 'db_private', id: 'private' },
  ];
  const getAgents = jest.fn(async (ids: string[]) => saved.filter(({ id }) => ids.includes(id)));
  const getResourcePermissionsMap = jest.fn<
    ReturnType<GetResourcePermissionsMap>,
    Parameters<GetResourcePermissionsMap>
  >(
    async () =>
      new Map([
        ['db_local', PermissionBits.VIEW],
        ['db_remote', PermissionBits.VIEW],
        ['db_private', PermissionBits.EDIT],
      ]),
  );
  const references = createAgentReferences({ getAgents, getResourcePermissionsMap });
  return { references, getAgents, getResourcePermissionsMap };
}

describe('createAgentReferences', () => {
  it('tells missing, unauthorized and remote agents apart, with one read of each kind', async () => {
    const { references, getAgents, getResourcePermissionsMap } = setup();

    await expect(
      references.classify(['local', 'remote', 'private', 'gone', 'local'], user),
    ).resolves.toEqual({ missing: ['gone'], unauthorized: ['private'], remote: ['remote'] });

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

  it('reports a handoff to a remote agent, and lets the new agent name itself', async () => {
    const { references } = setup();
    const edges = [{ from: 'new', to: 'remote' }];

    await expect(
      references.checkEdges({ edges, user, allowedMissingIds: new Set(['new']) }),
    ).resolves.toEqual({ missing: [], unauthorized: [], remote: ['remote'] });
    await expect(references.checkEdges({ edges, user })).resolves.toMatchObject({
      missing: ['new'],
    });
  });

  it('allows a remote agent as a subagent, but not in a team', async () => {
    const { references } = setup();
    const alone = { enabled: true, agent_ids: ['remote'] };
    const both = { ...alone, graphs: [team('local', 'remote')] };

    await expect(
      references.checkSubagents({ subagents: alone, user, capabilities }),
    ).resolves.toEqual({ missing: [], unauthorized: [], remote: [] });
    await expect(
      references.checkSubagents({
        subagents: both,
        user,
        capabilities: [...capabilities, AgentCapabilities.subagent_graphs],
      }),
    ).resolves.toEqual({ missing: [], unauthorized: [], remote: ['remote'] });
  });

  it('checks no subagents where they are off', async () => {
    const { references, getAgents } = setup();
    const subagents = { enabled: true, agent_ids: ['gone'] };

    await expect(references.checkSubagents({ subagents, user })).resolves.toBeNull();
    await expect(
      references.checkSubagents({
        subagents: { ...subagents, enabled: false },
        user,
        capabilities,
      }),
    ).resolves.toBeNull();
    await expect(
      references.checkSubagents({ subagents: { enabled: true }, user, capabilities }),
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

  it('counts a remote agent as a team member only in a team', () => {
    const subagents = { agent_ids: ['other'], graphs: [team('remote', 'local')] };
    expect(selectRemoteTeamMembers(subagents, ['remote', 'other'])).toEqual(['remote']);
    expect(selectRemoteTeamMembers(undefined, ['other'])).toEqual([]);
  });
});

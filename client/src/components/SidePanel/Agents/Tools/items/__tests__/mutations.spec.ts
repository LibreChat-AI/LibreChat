import { AgentCapabilities, ArtifactModes } from 'librechat-data-provider';
import type { AgentItem } from '../types';
import { makePlugin, makeSkill, makeMcpServer, makeAction } from 'test/itemFactories';
import { computeToggleAction, replaceOtherArtifacts } from '../mutations';

const builtinCode: AgentItem = {
  kind: 'builtin',
  id: 'execute_code',
  name: 'Code',
  description: '',
  iconKey: 'execute_code',
};

const builtinArtifacts: AgentItem = {
  kind: 'builtin',
  id: 'artifacts',
  name: 'Art',
  description: '',
  iconKey: 'artifacts',
};

const tool: AgentItem = {
  kind: 'tool',
  id: 'dalle',
  name: 'DALL-E',
  description: '',
  iconKey: 'tool',
  plugin: makePlugin({ pluginKey: 'dalle' }),
};

const skill: AgentItem = {
  kind: 'skill',
  id: 's1',
  name: 'Skill',
  description: '',
  iconKey: 'skill',
  skill: makeSkill({ _id: 's1' }),
};

const mcp: AgentItem = {
  kind: 'mcp',
  id: 'srv',
  name: 'srv',
  description: '',
  iconKey: 'mcp',
  server: makeMcpServer({ serverName: 'srv' }),
  toolCount: 0,
};

const action: AgentItem = {
  kind: 'action',
  id: 'a1',
  name: 'A1',
  description: '',
  iconKey: 'action',
  action: makeAction({ action_id: 'a1', agent_id: 'agt' }),
  endpointCount: 1,
};

describe('computeToggleAction', () => {
  test('toggling execute_code on writes the boolean flag', () => {
    expect(computeToggleAction(builtinCode, { selected: false })).toEqual({
      type: 'builtin',
      field: AgentCapabilities.execute_code,
      value: true,
    });
  });

  test('toggling execute_code off writes false', () => {
    expect(computeToggleAction(builtinCode, { selected: true })).toEqual({
      type: 'builtin',
      field: AgentCapabilities.execute_code,
      value: false,
    });
  });

  test('toggling artifacts on writes the default mode', () => {
    expect(computeToggleAction(builtinArtifacts, { selected: false })).toEqual({
      type: 'builtin',
      field: AgentCapabilities.artifacts,
      value: ArtifactModes.DEFAULT,
    });
  });

  test('toggling artifacts off writes empty string', () => {
    expect(computeToggleAction(builtinArtifacts, { selected: true })).toEqual({
      type: 'builtin',
      field: AgentCapabilities.artifacts,
      value: '',
    });
  });

  test('toggling a tool emits a tools-array patch', () => {
    expect(computeToggleAction(tool, { selected: false })).toEqual({
      type: 'tool-add',
      id: 'dalle',
    });
    expect(computeToggleAction(tool, { selected: true })).toEqual({
      type: 'tool-remove',
      id: 'dalle',
    });
  });

  test('toggling a skill emits a skills-array patch', () => {
    expect(computeToggleAction(skill, { selected: false })).toEqual({
      type: 'skill-add',
      id: 's1',
    });
  });

  test('toggling an MCP server emits add/remove patches keyed by server name', () => {
    expect(computeToggleAction(mcp, { selected: false })).toEqual({
      type: 'mcp-add',
      serverName: 'srv',
    });
    expect(computeToggleAction(mcp, { selected: true })).toEqual({
      type: 'mcp-remove',
      serverName: 'srv',
    });
  });

  test('toggling an action emits add/remove patches keyed by action id', () => {
    expect(computeToggleAction(action, { selected: false })).toEqual({
      type: 'action-add',
      actionId: 'a1',
    });
    expect(computeToggleAction(action, { selected: true })).toEqual({
      type: 'action-remove',
      actionId: 'a1',
    });
  });
});

describe.each(['ask_user_question', 'agent_builder', 'artifact_tools', 'schedule', 'subscribe'])(
  'computeToggleAction — %s builtin',
  (id) => {
    const item = { kind: 'builtin', id, iconKey: id, name: 'name', description: 'description' };

    test('toggles agent.tools, never a capability field', () => {
      expect(computeToggleAction(item as never, { selected: false })).toEqual({
        type: 'tool-add',
        id,
      });
      expect(computeToggleAction(item as never, { selected: true })).toEqual({
        type: 'tool-remove',
        id,
      });
    });
  },
);

describe('replaceOtherArtifacts', () => {
  const library = AgentCapabilities.artifact_tools;
  const artifacts = (value: string) =>
    ({ type: 'builtin', field: AgentCapabilities.artifacts, value }) as const;

  test('turns the other kind off when one is turned on', () => {
    const form = { artifacts: 'default', tools: ['calculator', library] };
    expect(replaceOtherArtifacts({ type: 'tool-add', id: library }, form)).toEqual({
      artifacts: '',
    });
    expect(replaceOtherArtifacts(artifacts('default'), form)).toEqual({ tools: ['calculator'] });
  });

  test('changes nothing else', () => {
    const form = { artifacts: 'default', tools: ['calculator', library] };
    expect(replaceOtherArtifacts(artifacts(''), form)).toEqual({});
    expect(replaceOtherArtifacts({ type: 'tool-add', id: 'dalle' }, form)).toEqual({});
    expect(replaceOtherArtifacts({ type: 'tool-remove', id: library }, form)).toEqual({});
    expect(replaceOtherArtifacts({ type: 'tool-add', id: library }, {})).toEqual({});
    expect(replaceOtherArtifacts(artifacts('default'), { tools: ['calculator'] })).toEqual({});
  });
});

import { model, models } from 'mongoose';
import agentSchema from './agent';

it('round-trips per-chat machine selection without changing the default', () => {
  const Agent = models.WorkspaceDefaultAgent ?? model('WorkspaceDefaultAgent', agentSchema);
  const agent = new Agent({
    code_environment_id: 'machine-a',
    code_environment_ids: ['machine-b'],
  });
  expect(new Agent(agent.toObject()).toObject()).toMatchObject({
    code_environment_id: 'machine-a',
    code_environment_ids: ['machine-b'],
  });
  agent.code_environment_ids = [];
  expect(new Agent(agent.toObject()).toObject().code_environment_ids).toEqual([]);
  expect(new Agent({}).code_environment_ids).toBeUndefined();
});

it('persists repository instruction preference and rejects unknown modes', () => {
  const Agent = models.WorkspaceDefaultAgent ?? model('WorkspaceDefaultAgent', agentSchema);
  const agent = new Agent({ repositoryInstructions: 'off' });
  expect(new Agent(agent.toObject()).repositoryInstructions).toBe('off');
  agent.repositoryInstructions = 'invalid';
  expect(agent.validateSync()?.errors.repositoryInstructions).toBeDefined();
});

it('retains the agent workspace preference and explicit reset through serialization', () => {
  const Agent = models.WorkspaceDefaultAgent ?? model('WorkspaceDefaultAgent', agentSchema);
  const agent = new Agent({ code_environment_id: 'machine-a', code_workspace_id: 'project-a' });
  expect(new Agent(agent.toObject()).toObject().code_workspace_id).toBe('project-a');
  agent.code_workspace_id = '';
  expect(new Agent(agent.toObject()).toObject().code_workspace_id).toBe('');
});

it('stores additional workspace defaults as strings and distinguishes an empty list from absence', () => {
  // Evaluate the schema while the test runs so mutation coverage can observe its initializer.
  jest.isolateModules(() => {
    const { model } = jest.requireActual<typeof import('mongoose')>('mongoose');
    const { default: schema } = jest.requireActual<typeof import('./agent')>('./agent');
    const Agent = model('AdditionalWorkspaceDefaults', schema);
    const agent = new Agent({});
    expect(agent.toObject().code_additional_workspace_ids).toBeUndefined();

    agent.set('code_additional_workspace_ids', ['librechat', 42]);
    expect(Agent.hydrate(agent.toObject()).code_additional_workspace_ids).toEqual([
      'librechat',
      '42',
    ]);

    agent.code_additional_workspace_ids = [];
    expect(Agent.hydrate(agent.toObject()).code_additional_workspace_ids).toEqual([]);
  });
});

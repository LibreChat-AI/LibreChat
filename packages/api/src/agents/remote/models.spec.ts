import express from 'express';
import request from 'supertest';
import { EModelEndpoint, PermissionBits, ResourceType } from 'librechat-data-provider';
import type { AgentModelRequest } from './models';
import { createAgentModelHandlers } from './models';

const createdAt = new Date('2026-01-01T00:00:00Z');
const agents = ['agent_named', 'agent_other'].map((id) => ({
  id,
  _id: `object_${id}`,
  name: id,
  description: 'An agent',
  provider: 'openAI',
  createdAt,
}));
const modelSpecs = {
  enforce: true,
  prioritize: true,
  list: [
    {
      name: 'named',
      label: 'Named',
      preset: { endpoint: EModelEndpoint.agents, agent_id: 'agent_named' },
    },
  ],
};
const deps = {
  findAccessibleResources: jest.fn(async () => agents.map(({ _id }) => _id)),
  getAgentModelSummaries: jest.fn(async (ids: string[]) =>
    agents.filter(({ _id }) => ids.includes(_id)),
  ),
  getAgent: jest.fn(async ({ id }: { id: string }) => agents.find((a) => a.id === id) ?? null),
};
const lists = ['/models', '/responses/models'];

function appFor({ user, config }: Pick<AgentModelRequest, 'user' | 'config'>) {
  const app = express();
  const handlers = createAgentModelHandlers(deps);
  app.use((req, _res, next) => {
    Object.assign(req, { user, config });
    next();
  });
  app.get('/models', handlers.listChatModels);
  app.get('/models/:model', handlers.getChatModel);
  app.get('/responses/models', handlers.listResponseModels);
  return app;
}
const user = { id: 'user', role: 'USER' };
const enforced = appFor({ user, config: { modelSpecs } });
const open = appFor({ user, config: { modelSpecs: { ...modelSpecs, enforce: false } } });
const ids = (body: { data: { id: string }[] }) => body.data.map(({ id }) => id);

beforeEach(() => jest.clearAllMocks());

describe.each(lists)('GET %s', (path) => {
  it('lists the agents that the caller may use', async () => {
    const { body } = await request(open).get(path).expect(200);
    expect(ids(body)).toEqual(['agent_named', 'agent_other']);
    expect(body.data[0]).toMatchObject({
      object: 'model',
      name: 'agent_named',
      provider: 'openAI',
      owned_by: 'librechat',
      created: createdAt.getTime() / 1000,
    });
    expect(deps.findAccessibleResources).toHaveBeenCalledWith({
      userId: 'user',
      role: 'USER',
      resourceType: ResourceType.REMOTE_AGENT,
      requiredPermissions: PermissionBits.VIEW,
    });
  });

  it('lists only agents that an enforced spec names', async () => {
    expect(ids((await request(enforced).get(path).expect(200)).body)).toEqual(['agent_named']);
  });

  it('answers a caller without agents with an empty list, and reads no agent', async () => {
    deps.findAccessibleResources.mockResolvedValueOnce([]);
    const { body } = await request(open).get(path).expect(200);
    expect(body).toEqual({ object: 'list', data: [] });
    expect(deps.getAgentModelSummaries).not.toHaveBeenCalled();
  });

  it('asks for a signed-in caller', async () => {
    const { body } = await request(appFor({})).get(path).expect(401);
    expect(body.error.type).toBe('auth_error');
  });

  it('keeps the cause of a failure out of the answer', async () => {
    deps.findAccessibleResources.mockRejectedValueOnce(new Error('private host'));
    const { body } = await request(open).get(path).expect(500);
    expect(body.error).toMatchObject({ type: 'server_error', message: 'Failed to list models' });
  });
});

describe('GET /models/:model', () => {
  it('describes an agent that the caller may use', async () => {
    const { body } = await request(enforced).get('/models/agent_named').expect(200);
    expect(body).toMatchObject({ id: 'agent_named', root: 'agent_named', parent: null });
  });

  it('answers an agent that no enforced spec names like an unknown one, without a read', async () => {
    const unnamed = await request(enforced).get('/models/agent_other').expect(404);
    expect(deps.getAgent).not.toHaveBeenCalled();
    const unknown = await request(open).get('/models/agent_unknown').expect(404);
    expect(unnamed.body.error).toEqual({
      ...unknown.body.error,
      message: 'Model not found: agent_other',
    });
  });

  it('refuses an agent that the caller may not use', async () => {
    deps.findAccessibleResources.mockResolvedValueOnce(['object_agent_named']);
    const { body } = await request(open).get('/models/agent_other').expect(403);
    expect(body.error.code).toBe('access_denied');
  });

  it('keeps the cause of a failure out of the answer', async () => {
    deps.getAgent.mockRejectedValueOnce(new Error('private host'));
    const { body } = await request(open).get('/models/agent_named').expect(500);
    expect(body.error.message).toBe('Failed to get model');
  });
});

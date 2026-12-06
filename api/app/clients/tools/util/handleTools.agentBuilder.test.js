/**
 * Covers the production binding of the agent builder tools in `handleTools.js`: the real
 * agent model methods, ACL service, capability check and role lookup. Only the config
 * service is mocked.
 */
const mongoose = require('mongoose');
const { v4: uuidv4 } = require('uuid');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { createModels, createMethods } = require('@librechat/data-schemas');
const {
  SystemRoles,
  AccessRoleIds,
  PrincipalType,
  ResourceType,
} = require('librechat-data-provider');

const mockCheckCapability = jest.fn(async () => true);

jest.mock('~/server/services/Config', () => ({
  ...jest.requireActual('~/server/services/Config'),
  checkCapability: (...args) => mockCheckCapability(...args),
  getMCPServerTools: jest.fn(async () => ({})),
}));

const {
  registerAgentBuilderTools,
  GET_AGENT_TOOL_NAME,
  LIST_AGENTS_TOOL_NAME,
} = require('@librechat/api');
const { grantPermission } = require('~/server/services/PermissionService');
const { createAgent } = require('~/models');
const { loadTools } = require('./handleTools');

describe('loadTools — agent builder binding', () => {
  let mongoServer;
  let models;

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
    models = createModels(mongoose);
    Object.assign(mongoose.models, models);
    const methods = createMethods(mongoose);
    await methods.seedDefaultRoles();
    await methods.initializeRoles();
  }, 60_000);

  afterAll(async () => {
    await mongoose.disconnect();
    await mongoServer?.stop();
  });

  beforeEach(() => {
    mockCheckCapability.mockClear();
  });

  async function setup() {
    const owner = await models.User.create({ email: `${uuidv4()}@test.com`, provider: 'local' });
    const viewer = await models.User.create({ email: `${uuidv4()}@test.com`, provider: 'local' });
    const agent = await createAgent({
      id: `agent_${uuidv4()}`,
      name: 'Bound Agent',
      description: 'Reads through the real models',
      provider: 'openai',
      model: 'gpt-4o',
      author: owner._id,
    });
    await grantPermission({
      principalType: PrincipalType.USER,
      principalId: viewer._id,
      resourceType: ResourceType.AGENT,
      resourceId: agent._id,
      accessRoleId: AccessRoleIds.AGENT_VIEWER,
      grantedBy: owner._id,
    });
    const toolRegistry = new Map();
    registerAgentBuilderTools({ toolRegistry, toolDefinitions: [] });
    const req = {
      user: { id: viewer._id.toString(), _id: viewer._id, role: SystemRoles.USER },
      config: {},
    };
    return { agent, req, toolRegistry };
  }

  it('builds both tools and reads an agent the user can view', async () => {
    const { agent, req, toolRegistry } = await setup();

    const { loadedTools } = await loadTools({
      user: req.user.id,
      tools: [LIST_AGENTS_TOOL_NAME, GET_AGENT_TOOL_NAME],
      options: { req, toolRegistry },
    });
    const byName = new Map(loadedTools.map((tool) => [tool.name, tool]));

    expect([...byName.keys()].sort()).toEqual([GET_AGENT_TOOL_NAME, LIST_AGENTS_TOOL_NAME]);
    expect(mockCheckCapability).toHaveBeenCalledWith(req, 'agent_builder');

    const got = JSON.parse(String(await byName.get(GET_AGENT_TOOL_NAME).invoke({ id: agent.id })));
    expect(got).toEqual({
      id: agent.id,
      name: 'Bound Agent',
      description: 'Reads through the real models',
    });

    const listed = JSON.parse(String(await byName.get(LIST_AGENTS_TOOL_NAME).invoke({})));
    expect(listed.agents.map((row) => row.id)).toContain(agent.id);
  });

  it('builds no tool when the capability is off', async () => {
    const { req, toolRegistry } = await setup();
    mockCheckCapability.mockResolvedValueOnce(false).mockResolvedValueOnce(false);

    const { loadedTools } = await loadTools({
      user: req.user.id,
      tools: [LIST_AGENTS_TOOL_NAME, GET_AGENT_TOOL_NAME],
      options: { req, toolRegistry },
    });

    expect(loadedTools).toEqual([]);
  });
});

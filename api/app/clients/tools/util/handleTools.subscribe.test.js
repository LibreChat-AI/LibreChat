/**
 * Covers the production binding of the subscribe tools in `handleTools.js`: the real models, role
 * lookup and events service. Only the config service is mocked.
 */
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { createModels, createMethods } = require('@librechat/data-schemas');
const { SystemRoles } = require('librechat-data-provider');

const mockCheckCapability = jest.fn(async () => true);
const mockGetAppConfig = jest.fn();

jest.mock('~/server/services/Config/app', () => ({
  ...jest.requireActual('~/server/services/Config/app'),
  getAppConfig: mockGetAppConfig,
}));
jest.mock('~/server/services/Config', () => ({
  ...jest.requireActual('~/server/services/Config'),
  checkCapability: (...args) => mockCheckCapability(...args),
  getMCPServerTools: jest.fn(async () => ({})),
}));

const { registerSubscribeTools } = require('@librechat/api');
const { getRoleByName } = require('~/models');
const { loadTools } = require('./handleTools');

describe('loadTools — subscribe tools', () => {
  const NAMES = ['find_subscriptions', 'subscribe', 'unsubscribe'];
  let mongoServer;
  let user;

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
    const models = createModels(mongoose);
    Object.assign(mongoose.models, models);
    const methods = createMethods(mongoose);
    await methods.seedDefaultRoles();
    await methods.initializeRoles();
    // Events are off for every role until an operator allows them.
    await models.Role.updateOne(
      { name: SystemRoles.ADMIN },
      { $set: { 'permissions.AGENT_EVENTS': { USE: true, CREATE: true } } },
    );
    user = await models.User.create({ email: 'subscribe@test.com', provider: 'local' });
  }, 60_000);

  afterAll(async () => {
    await mongoose.disconnect();
    await mongoServer?.stop();
  });

  const events = { enabled: true };
  const config = { endpoints: { agents: { events } } };

  async function load() {
    mockGetAppConfig.mockResolvedValue(config);
    const req = {
      app: { locals: {} },
      user: { id: user._id.toString(), _id: user._id, role: SystemRoles.ADMIN },
      body: { conversationId: 'chat-1' },
      config,
    };
    const toolRegistry = new Map();
    await registerSubscribeTools({ req, config, user: req.user, toolRegistry, getRoleByName });
    const { loadedTools } = await loadTools({
      user: req.user.id,
      agent: { id: 'agent_1', model: 'some-model' },
      tools: NAMES,
      options: { req, toolRegistry },
    });
    const tools = new Map(loadedTools.map((tool) => [tool.name, tool]));
    const call = async (name, input) => JSON.parse(String(await tools.get(name).invoke(input)));
    return { req, tools, call };
  }

  it('lists what can be followed and what this chat follows from the real store', async () => {
    const { req, tools, call } = await load();
    expect([...tools.keys()].sort()).toEqual([...NAMES].sort());
    expect(mockCheckCapability).toHaveBeenCalledWith(req, 'subscribe');
    const { services, this_chat_follows, limits } = await call('find_subscriptions', {});
    expect(services).toMatchObject([{ service: 'GitHub', not_connected: expect.any(String) }]);
    expect(this_chat_follows).toEqual([]);
    expect(limits).toEqual({ items_a_chat: 5, days: 14, runs_an_hour: expect.any(Number) });
  });

  it('follows nothing in a chat that is not stored', async () => {
    const { call } = await load();
    const { error } = await call('subscribe', { item: 'acme/widget#42' });
    expect(error.code).toBe('no_chat');
  });

  it('builds no tool when the capability is off', async () => {
    mockCheckCapability.mockResolvedValue(false);
    const { tools } = await load();
    expect(tools.size).toBe(0);
  });
});

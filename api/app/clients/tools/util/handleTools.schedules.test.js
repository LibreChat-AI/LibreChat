/**
 * Covers the production binding of the schedule tools in `handleTools.js`: the real models, role
 * lookup and schedule service. Only the config service is mocked.
 */
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { createModels, createMethods } = require('@librechat/data-schemas');
const { SystemRoles } = require('librechat-data-provider');

const mockCheckCapability = jest.fn(async () => true);

jest.mock('~/server/services/Config', () => ({
  ...jest.requireActual('~/server/services/Config'),
  checkCapability: (...args) => mockCheckCapability(...args),
  getMCPServerTools: jest.fn(async () => ({})),
}));

const { registerScheduleTools } = require('@librechat/api');
const { getRoleByName } = require('~/models');
const { loadTools } = require('./handleTools');

describe('loadTools — schedule tools', () => {
  const NAMES = ['create_schedule', 'list_schedules', 'cancel_schedule'];
  let mongoServer;
  let methods;
  let user;

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
    const models = createModels(mongoose);
    Object.assign(mongoose.models, models);
    methods = createMethods(mongoose);
    await methods.seedDefaultRoles();
    await methods.initializeRoles();
    user = await models.User.create({ email: 'schedules@test.com', provider: 'local' });
  }, 60_000);

  afterAll(async () => {
    await mongoose.disconnect();
    await mongoServer?.stop();
  });

  async function load() {
    const req = {
      app: { locals: { scheduleEngineState: 'unavailable' } },
      user: { id: user._id.toString(), _id: user._id, role: SystemRoles.USER },
      config: { interfaceConfig: { schedules: true } },
    };
    const toolRegistry = new Map();
    await registerScheduleTools({ req, user: req.user, toolRegistry, getRoleByName });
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

  it("lists and cancels the person's schedules in the real store", async () => {
    const { req, tools, call } = await load();
    expect([...tools.keys()].sort()).toEqual([...NAMES].sort());
    expect(mockCheckCapability).toHaveBeenCalledWith(req, 'schedule');

    await methods.createScheduleWithSlot(
      {
        id: 'sched_1',
        user: user._id,
        name: 'Check',
        prompt: 'Check again',
        agent_id: 'agent_1',
        cadence: { frequency: 'daily', hour: 9, minute: 0 },
        timezone: 'UTC',
        target: 'new',
        enabled: true,
        clientRequestId: 'request-1',
        origin: { conversationId: 'chat-1' },
      },
      10,
    );
    expect((await call('list_schedules', {})).schedules).toMatchObject([{ id: 'sched_1' }]);
    expect((await call('cancel_schedule', { id: 'sched_1' })).cancelled.id).toBe('sched_1');
    expect((await call('list_schedules', {})).schedules).toEqual([]);
  });

  it('refuses to create one while no engine runs schedules', async () => {
    const { call } = await load();
    const { error } = await call('create_schedule', { name: 'a', prompt: 'b', in_minutes: 5 });
    expect(error.code).toBe('unavailable');
  });

  it('builds no tool when the capability is off', async () => {
    mockCheckCapability.mockResolvedValue(false);
    const { tools } = await load();
    expect(tools.size).toBe(0);
  });
});

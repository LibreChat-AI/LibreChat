import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { tenantStorage, runAsSystem } from '~/config/tenantContext';
import { createAgentChannelMethods } from './channel';
import { createModels } from '~/models';

let mongo: MongoMemoryServer;
let methods: ReturnType<typeof createAgentChannelMethods>;
const tenantId = 'tenant-a';
const scope = <T>(fn: () => Promise<T>) => tenantStorage.run({ tenantId }, fn);

function channel(channelId: string, extra: Record<string, unknown> = {}) {
  return {
    channelId,
    tenantId,
    agentId: 'agent-1',
    createdBy: 'admin-1',
    type: 'slack',
    status: 'active',
    credentialMode: 'shared',
    revision: 'revision-1',
    ...extra,
  };
}

function run(channelId: string, receivedAt: number, tenant = tenantId) {
  return { tenantId: tenant, channelId, runId: `${channelId}-${receivedAt}`, receivedAt };
}

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  createModels(mongoose);
  methods = createAgentChannelMethods(mongoose);
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

beforeEach(async () => {
  await runAsSystem(async () => {
    await mongoose.models.AgentChannel.deleteMany({});
    await mongoose.models.ChannelRun.deleteMany({});
  });
});

describe('connection activity', () => {
  test('lists each connection with when its newest message arrived, and none before one', async () => {
    await mongoose.models.AgentChannel.collection.insertMany([
      channel('channel-1'),
      channel('channel-2'),
    ]);
    await mongoose.models.ChannelRun.collection.insertMany([
      run('channel-1', 1000),
      run('channel-1', 3000),
      run('channel-1', 2000),
      run('channel-2', 9000, 'tenant-b'),
    ]);
    const listed = await scope(() => methods.listAgentChannels('agent-1'));
    expect(listed.map(({ channelId, lastMessageAt }) => ({ channelId, lastMessageAt }))).toEqual([
      { channelId: 'channel-1', lastMessageAt: 3000 },
      { channelId: 'channel-2', lastMessageAt: undefined },
    ]);
  });

  test('reads the newest message through an index led by tenant and connection', () => {
    const indexes = mongoose.models.ChannelRun.schema.indexes();
    expect(indexes.map(([key]) => key)).toContainEqual({
      tenantId: 1,
      channelId: 1,
      receivedAt: -1,
    });
  });

  test('records the latest start of a bound gateway and never moves it back', async () => {
    await mongoose.models.AgentChannel.collection.insertOne(channel('channel-1'));
    await expect(scope(() => methods.recordAgentChannelStart('channel-1', 5000))).resolves.toBe(
      true,
    );
    await scope(() => methods.recordAgentChannelStart('channel-1', 4000));
    const [listed] = await scope(() => methods.listAgentChannels('agent-1'));
    expect(listed.gatewayStartedAt).toBe(5000);
    expect(listed.revision).toBe('revision-1');
  });

  test.each([
    ['a disabled connection', { status: 'disabled' }],
    ['a shared-workspace connection', { workspaceId: 'workspace-1' }],
  ])('leaves %s without a start', async (_name, extra) => {
    await mongoose.models.AgentChannel.collection.insertOne(channel('channel-1', extra));
    await expect(scope(() => methods.recordAgentChannelStart('channel-1', 5000))).resolves.toBe(
      false,
    );
    const stored = await mongoose.models.AgentChannel.collection.findOne({
      channelId: 'channel-1',
    });
    expect(stored?.gatewayStartedAt).toBeUndefined();
  });

  test("never records a start on another tenant's connection", async () => {
    await mongoose.models.AgentChannel.collection.insertOne(channel('channel-1'));
    await expect(
      tenantStorage.run({ tenantId: 'tenant-b' }, () =>
        methods.recordAgentChannelStart('channel-1', 5000),
      ),
    ).resolves.toBe(false);
  });
});

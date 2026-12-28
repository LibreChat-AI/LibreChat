import express from 'express';
import mongoose from 'mongoose';
import request from 'supertest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createModels, createMethods, tenantStorage, runAsSystem } from '@librechat/data-schemas';
import { createChannelHandlers } from './service';

jest.mock('@librechat/data-schemas', () => {
  process.env.CREDS_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  return jest.requireActual('@librechat/data-schemas');
});

const serviceToken = 'local-test-service-token-32-characters';
const owner = '507f1f77bcf86cd799439011';
const tenantId = 'tenant-a';
let mongo: MongoMemoryServer;
let db: ReturnType<typeof createMethods>;
let app: express.Express;
let config: Record<string, unknown>;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri(), { autoIndex: false, autoCreate: false });
  createModels(mongoose);
  db = createMethods(mongoose);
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
  config = { enabled: true };
  const handlers = createChannelHandlers({
    db,
    serviceToken: () => serviceToken,
    config: async () => config,
    getAgent: async (id) => ({ id, name: 'Test Agent' }),
    verifySlackToken: async () => ({ teamId: 'TTEST', botUserId: 'UTEST', appId: 'ATEST' }),
    logError: jest.fn(),
  });
  app = express();
  app.use(express.json());
  app.use('/ui', (req, _res, next) => {
    Object.assign(req, { user: { id: owner, tenantId } });
    tenantStorage.run({ tenantId }, async () => next());
  });
  app.get('/ui/:agentId/channels', handlers.list);
  app.post('/ui/:agentId/channels', handlers.create);
  app.patch('/ui/:agentId/channels/:channelId', handlers.update);
  app.get('/service/slack/:tenantId/:channelId', handlers.bundle);
  app.post('/service/slack/:tenantId/:channelId/started', handlers.started);
});

async function activeChannel(): Promise<string> {
  const created = await request(app)
    .post('/ui/agent-test/channels')
    .send({ type: 'slack', credentialMode: 'shared' })
    .expect(201);
  const channelId: string = created.body.channelId;
  await request(app)
    .patch(`/ui/agent-test/channels/${channelId}`)
    .send({ slack: { botToken: 'xoxb-local-test', appId: 'ATEST' } })
    .expect(200);
  return channelId;
}

function started(path: string, token = serviceToken) {
  return request(app).post(path).set('Authorization', `Bearer ${token}`).send({});
}

describe('gateway start and newest message', () => {
  it('lists a new connection with neither a start nor a message', async () => {
    await activeChannel();
    const listed = await request(app).get('/ui/agent-test/channels').expect(200);
    expect(listed.body[0]).not.toHaveProperty('gatewayStartedAt');
    expect(listed.body[0]).not.toHaveProperty('lastMessageAt');
  });

  it('records a start only through the service token and the connection tenant', async () => {
    const id = await activeChannel();
    await started(`/service/slack/${tenantId}/${id}/started`, 'x'.repeat(40)).expect(401);
    await started(`/service/slack/tenant-b/${id}/started`).expect(404);
    const before = Date.now();
    await started(`/service/slack/${tenantId}/${id}/started`).expect(204);
    await runAsSystem(async () =>
      mongoose.models.ChannelRun.collection.insertOne({
        tenantId,
        channelId: id,
        runId: 'run-1',
        receivedAt: 1234,
      }),
    );
    const [listed] = (await request(app).get('/ui/agent-test/channels').expect(200)).body;
    expect(listed.gatewayStartedAt).toBeGreaterThanOrEqual(before);
    expect(listed.lastMessageAt).toBe(1234);
  });

  it('changes neither the revision, the update time nor the gateway bundle', async () => {
    const id = await activeChannel();
    const stored = () =>
      runAsSystem(async () => mongoose.models.AgentChannel.collection.findOne({ channelId: id }));
    const before = await stored();
    await started(`/service/slack/${tenantId}/${id}/started`).expect(204);
    const after = await stored();
    expect(after?.gatewayStartedAt).toEqual(expect.any(Number));
    expect(after?.revision).toBe(before?.revision);
    expect(after?.updatedAt).toEqual(before?.updatedAt);
    const bundle = await request(app)
      .get(`/service/slack/${tenantId}/${id}`)
      .set('Authorization', `Bearer ${serviceToken}`)
      .expect(200);
    expect(bundle.body.channel.revision).toBe(before?.revision);
    expect(bundle.body.channel).not.toHaveProperty('gatewayStartedAt');
    expect(bundle.body.channel).not.toHaveProperty('lastMessageAt');
  });

  it('records no start for a shared-workspace connection, which has no gateway of its own', async () => {
    const id = await activeChannel();
    await runAsSystem(async () =>
      mongoose.models.AgentChannel.collection.updateOne(
        { channelId: id },
        { $set: { workspaceId: 'workspace-1' } },
      ),
    );
    await started(`/service/slack/${tenantId}/${id}/started`).expect(404);
    config = { enabled: true, transport: 'webhook', slackApp: { enabled: true } };
    await started(`/service/slack/${tenantId}/${id}/started`).expect(404);
    const stored = await runAsSystem(async () =>
      mongoose.models.AgentChannel.collection.findOne({ channelId: id }),
    );
    expect(stored?.gatewayStartedAt).toBeUndefined();
  });
});

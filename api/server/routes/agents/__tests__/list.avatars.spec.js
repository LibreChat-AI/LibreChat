/** The shared jest setup stubs `~/config`; the route must reach the real MCP registry. */
jest.mock('~/config', () => jest.requireActual('~/config'));
jest.mock('~/server/services/Config', () => ({
  ...jest.requireActual('~/server/services/Config'),
  getAppConfig: jest.fn().mockResolvedValue({}),
  getCachedTools: jest.fn().mockResolvedValue({}),
}));
/** Signing an S3 URL is the one external call of this route. */
jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  refreshAgentS3AvatarUrl: jest.fn(),
}));

const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { createModels, createMethods } = require('@librechat/data-schemas');
const { SystemRoles, FileSources } = require('librechat-data-provider');
const { MCPServersRegistry, refreshAgentS3AvatarUrl } = require('@librechat/api');
const { getAppConfig } = require('~/server/services/Config');

describe('GET /agents - avatarRefresh', () => {
  let app;
  let mongoServer;
  let currentUser;

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
    Object.assign(mongoose.models, createModels(mongoose));
    await createMethods(mongoose).seedDefaultRoles();
    MCPServersRegistry.createInstance(mongoose, null, null);

    app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.user = currentUser;
      next();
    });
    app.use('/agents', require('~/server/routes/agents/v1').v1);
  }, 60_000);

  afterAll(async () => {
    await mongoose.disconnect();
    await mongoServer?.stop();
  });

  beforeEach(async () => {
    const { User, Agent, AclEntry } = mongoose.models;
    await Promise.all([User.deleteMany({}), Agent.deleteMany({}), AclEntry.deleteMany({})]);
    const user = await User.create({ username: 'alice', email: 'alice@test.com' });
    currentUser = { id: user._id.toString(), role: SystemRoles.USER, idOnTheSource: null };
    getAppConfig.mockResolvedValue({});
    for (const name of ['One', 'Two', 'Three']) {
      await request(app)
        .post('/agents')
        .send({ name, provider: 'openai', model: 'gpt-4o' })
        .expect(201);
    }
    await Agent.updateMany(
      {},
      { $set: { avatar: { source: FileSources.s3, filepath: 'https://bucket.test/avatar.png' } } },
    );
    getAppConfig.mockClear();
    refreshAgentS3AvatarUrl.mockReset();
  });

  /** Signs after a macrotask, so the signings in flight at once are one batch's. */
  const trackSignings = () => {
    const state = { inFlight: 0, peak: 0 };
    refreshAgentS3AvatarUrl.mockImplementation(async () => {
      state.inFlight++;
      state.peak = Math.max(state.peak, state.inFlight);
      await new Promise((resolve) => setImmediate(resolve));
      state.inFlight--;
      return 'https://bucket.test/avatar.png?signed';
    });
    return state;
  };

  const limits = (avatarRefresh) => ({ endpoints: { agents: { avatarRefresh } } });

  it('applies the configured limits without reading the config of the person', async () => {
    const signings = trackSignings();
    getAppConfig.mockResolvedValue(
      limits({ maxAgents: 2, batchSize: 1, coverageTtlMs: 7_200_000, coverageLimit: 1000 }),
    );

    const res = await request(app).get('/agents');

    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(3);
    expect(refreshAgentS3AvatarUrl).toHaveBeenCalledTimes(2);
    expect(signings.peak).toBe(1);
    /** A two hour window signs again any URL that expires within four. */
    expect(refreshAgentS3AvatarUrl.mock.calls[0][1]).toBe(4 * 60 * 60);
    /** Any other read of the config looks up the person's groups and overrides. */
    expect(getAppConfig.mock.calls).toEqual([[{ baseOnly: true }]]);
  });

  it('remembers no more agents than coverageLimit', async () => {
    trackSignings();
    getAppConfig.mockResolvedValue(limits({ coverageLimit: 1 }));

    await request(app).get('/agents');
    refreshAgentS3AvatarUrl.mockClear();
    await request(app).get('/agents');

    /** Two of the three were dropped, so the next list signs them again. */
    expect(refreshAgentS3AvatarUrl).toHaveBeenCalledTimes(2);
  });

  it('signs every avatar of the page at once when nothing is configured', async () => {
    const signings = trackSignings();

    await request(app).get('/agents');

    expect(refreshAgentS3AvatarUrl).toHaveBeenCalledTimes(3);
    expect(signings.peak).toBe(3);
    expect(refreshAgentS3AvatarUrl.mock.calls[0][1]).toBe(60 * 60);
  });
});

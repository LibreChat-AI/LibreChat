import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { PrincipalType, SystemRoles } from 'librechat-data-provider';
import { createModels, createMethods, SystemCapabilities } from '@librechat/data-schemas';
import type { AllMethods } from '@librechat/data-schemas';
import type { Request } from 'express';
import { generateCapabilityCheck, capabilityContextMiddleware } from '~/middleware/capabilities';
import {
  createAgentOfficialStatusHandler,
  getAgentOfficialStatusStartupConfig,
  isAgentOfficialStatusEnabled,
} from './officialStatus';

type Config = Parameters<typeof isAgentOfficialStatusEnabled>[0];

const config = { interfaceConfig: { agentOfficialStatus: { enabled: true } } } as Config;
const logger = { error: jest.fn(), warn: jest.fn() };

let mongo: MongoMemoryServer;
let methods: AllMethods;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  createModels(mongoose);
  methods = createMethods(mongoose);
}, 120000);

afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

beforeEach(async () => {
  await mongoose.connection.dropDatabase();
  jest.clearAllMocks();
});

describe('official agent status integration (MongoDB)', () => {
  it('resolves manage:agents and persists status through the real methods', async () => {
    const User = mongoose.models.User;
    const user = await User.create({
      name: 'Agent manager',
      email: 'agent-manager@test.com',
      password: 'password123',
      provider: 'local',
      role: SystemRoles.USER,
    });
    const caller = { id: user._id.toString(), role: SystemRoles.USER };
    const agentId = 'agent_official_status_integration';

    await methods.createAgent({
      id: agentId,
      name: 'Status integration agent',
      provider: 'openAI',
      model: 'gpt-4o-mini',
      author: user._id,
    });

    const { hasCapability, requireCapability } = generateCapabilityCheck({
      getUserPrincipals: methods.getUserPrincipals,
      hasCapabilityForPrincipals: methods.hasCapabilityForPrincipals,
    });
    const startupDeps = { hasCapability, logger };
    const handler = createAgentOfficialStatusHandler({
      setAgentOfficialStatus: methods.setAgentOfficialStatus,
      logger,
    });
    const app = express();
    app.use(express.json());
    app.use(capabilityContextMiddleware);
    app.use((req, _res, next) => {
      Object.assign(req, { user: caller });
      next();
    });
    app.put(
      '/agents/:id/official-status',
      requireCapability(SystemCapabilities.MANAGE_AGENTS),
      (req, res) => {
        Object.assign(req, { config });
        void handler(req as Request & { config?: Config }, res);
      },
    );

    await expect(getAgentOfficialStatusStartupConfig(startupDeps, config, caller)).resolves.toEqual(
      { canManageAgentOfficialStatus: false },
    );
    await request(app)
      .put(`/agents/${agentId}/official-status`)
      .send({ is_official: true })
      .expect(403);
    expect(await mongoose.models.Agent.findOne({ id: agentId }).lean()).toMatchObject({
      is_official: false,
    });

    await methods.grantCapability({
      principalType: PrincipalType.USER,
      principalId: user._id,
      capability: SystemCapabilities.MANAGE_AGENTS,
    });

    await expect(getAgentOfficialStatusStartupConfig(startupDeps, config, caller)).resolves.toEqual(
      { canManageAgentOfficialStatus: true },
    );
    await request(app)
      .put(`/agents/${agentId}/official-status`)
      .send({ is_official: true })
      .expect(200, { id: agentId, is_official: true });

    expect(await mongoose.models.Agent.findOne({ id: agentId }).lean()).toMatchObject({
      is_official: true,
    });
  });
});

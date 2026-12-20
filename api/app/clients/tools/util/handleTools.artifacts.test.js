/**
 * Covers the production binding of the artifact tools in `handleTools.js`: the real models, role
 * lookup, artifact service and local storage. Only the config service is mocked.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const mongoose = require('mongoose');
const childProcess = require('child_process');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { createModels, createMethods } = require('@librechat/data-schemas');
const { SystemRoles, exhibitsConfigSchema } = require('librechat-data-provider');

const mockCheckCapability = jest.fn(async () => true);
const mockUploads = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-tools-'));

jest.mock('~/server/services/Config', () => ({
  ...jest.requireActual('~/server/services/Config'),
  checkCapability: (...args) => mockCheckCapability(...args),
  getMCPServerTools: jest.fn(async () => ({})),
}));
const fork = jest.spyOn(childProcess, 'fork');

const { registerArtifactTools } = require('@librechat/api');
const { getRoleByName } = require('~/models');
const { loadTools } = require('./handleTools');
const forksAfterLoading = fork.mock.calls.length;

describe('loadTools — artifact tools', () => {
  const NAMES = ['create_artifact', 'update_artifact', 'read_artifact', 'list_artifacts'];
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
    fs.rmSync(mockUploads, { recursive: true, force: true });
  });

  async function load() {
    const user = await models.User.create({
      email: `${new mongoose.Types.ObjectId()}@test.com`,
      provider: 'local',
    });
    const req = {
      user: { id: user._id.toString(), _id: user._id, role: SystemRoles.USER },
      config: {
        fileStrategy: 'local',
        paths: { uploads: mockUploads, publicPath: mockUploads },
        exhibits: exhibitsConfigSchema.parse({
          enabled: true,
          origin: { url: 'https://artifacts.example.com' },
        }),
      },
    };
    const toolRegistry = new Map();
    await registerArtifactTools({ user: req.user, toolRegistry, getRoleByName, logger: console });
    const { loadedTools } = await loadTools({
      user: req.user.id,
      agent: { id: 'agent_1', model: 'some-model' },
      tools: NAMES,
      options: { req, toolRegistry },
    });
    return { req, tools: new Map(loadedTools.map((tool) => [tool.name, tool])) };
  }

  it('starts no process for a server that only loads them', () => {
    expect(forksAfterLoading).toBe(0);
  });

  it('creates an artifact and reads it back', async () => {
    const { req, tools } = await load();
    expect([...tools.keys()].sort()).toEqual([...NAMES].sort());
    expect(mockCheckCapability).toHaveBeenCalledWith(req, 'artifact_tools');

    const files = [{ path: 'index.html', content: '<h1>Sales</h1>' }];
    const input = { title: 'Sales', kind: 'html', files };
    const { artifact_id } = JSON.parse(String(await tools.get('create_artifact').invoke(input)));
    const text = String(await tools.get('read_artifact').invoke({ artifact_id }));
    expect(text).toContain('<h1>Sales</h1>');
  });

  it('builds no tool when the capability is off', async () => {
    mockCheckCapability.mockResolvedValue(false);
    const { tools } = await load();
    expect(tools.size).toBe(0);
  });
});

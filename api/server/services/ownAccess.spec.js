const { inspect } = require('util');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { MCPManager, MCPServersRegistry, loadWebSearchAuth } = require('@librechat/api');

/** The test setup replaces it for every other spec. */
jest.mock('~/config', () => jest.requireActual('~/config'));

require('~/db/models');
const { loadTools } = require('~/app/clients/tools/util/handleTools');
const { getUserPluginAuthValue, updateUserPluginAuth } = require('./PluginService');
const { loadAuthValues } = require('./Tools/credentials');
const { inPublicRun } = require('~/test/helpers/publicRun');
const { reinitMCPServer } = require('./Tools/mcp');

const SAVED = 'saved-key';
const FIELDS = ['GEMINI_API_KEY', 'KEENABLE_API_KEY'];
const userId = new mongoose.Types.ObjectId().toString();
const env = process.env;
let mongo;

/** Every path here goes on after an error, so a refusal alone would not end the run. */
describe('a run that others can read, where a path swallows the refusal', () => {
  beforeAll(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri());
    MCPServersRegistry.createInstance(mongoose);
    await MCPManager.createInstance({});
    for (const field of FIELDS) await updateUserPluginAuth(userId, field, 'plugin', SAVED);
  });
  afterAll(async () => {
    await mongoose.disconnect();
    await mongo.stop();
  });
  beforeEach(() => {
    process.env = { ...env };
    for (const field of [...FIELDS, 'GOOGLE_KEY']) delete process.env[field];
  });
  afterEach(() => {
    process.env = env;
  });

  it.each([
    [
      'a tool set up without its key',
      async () => {
        const { loadedTools } = await loadTools({
          user: userId,
          tools: ['gemini_image_gen'],
          options: { req: { user: { id: userId }, config: {} } },
        });
        return loadedTools;
      },
    ],
    ['a saved value read as missing', () => getUserPluginAuthValue(userId, FIELDS[0], false)],
    [
      'a web search that also works without a key',
      () =>
        loadWebSearchAuth({
          userId,
          loadAuthValues,
          webSearchConfig: {
            searchProvider: 'keenable',
            scraperProvider: 'keenable',
            rerankerType: 'none',
            keenableApiKey: '${KEENABLE_API_KEY}',
          },
        }),
    ],
    [
      'a tool server left out',
      () =>
        reinitMCPServer({
          user: { id: userId, role: 'USER' },
          serverName: 'mail',
          serverConfig: {
            type: 'streamable-http',
            url: 'https://mcp.example.com',
            requiresOAuth: true,
            source: 'yaml',
          },
        }),
    ],
  ])('is stopped all the same: %s', async (_name, work) => {
    const { result, stopped } = await inPublicRun(work);
    expect(inspect(result, { depth: 8 })).not.toContain(SAVED);
    expect(stopped).toBe(true);
  });
});

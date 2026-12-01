const mockCreateRun = jest.fn();

/** The two external boundaries: `createRun` builds the provider-backed graph, and the MCP
 *  manager is the app's connection to MCP servers, created at startup. Everything else, the
 *  database included, runs as in production. */
jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  createRun: (...args) => mockCreateRun(...args),
}));
jest.mock('~/config', () => ({
  ...jest.requireActual('~/config'),
  getMCPManager: jest.fn(() => ({ formatInstructionsForContext: jest.fn().mockResolvedValue('') })),
}));

const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { Constants, EModelEndpoint } = require('librechat-data-provider');
const { GenerationJobManager } = require('@librechat/api');
require('~/db/models');
const db = require('~/models');
const AgentClient = require('../client');

const userId = new mongoose.Types.ObjectId().toString();
const conversationId = 'convo-resume-skills';

const skillCall = (skillName) => ({
  type: 'tool_call',
  tool_call: { id: `call-${skillName}`, name: 'skill', args: JSON.stringify({ skillName }) },
});

let mongoServer;

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  /*
   * u1 ─ a1 (earlier-skill) ─ u2   <- the paused turn's user message
   *  └─ a1b (sibling-skill)
   */
  const turns = [
    ['u1', Constants.NO_PARENT, true, []],
    ['a1', 'u1', false, ['earlier-skill']],
    ['u2', 'a1', true, []],
    ['a1b', 'u1', false, ['sibling-skill']],
  ];
  for (const [messageId, parentMessageId, isCreatedByUser, skills] of turns) {
    await mongoose.models.Message.create({
      messageId,
      parentMessageId,
      conversationId,
      user: userId,
      isCreatedByUser,
      text: isCreatedByUser ? 'question' : '',
      content: skills.map(skillCall),
    });
  }
});

afterAll(async () => {
  await GenerationJobManager.destroy();
  await mongoose.disconnect();
  await mongoServer.stop();
});

function makeClient(primeInvokedSkills) {
  const client = new AgentClient({
    req: {
      user: { id: userId },
      body: { endpoint: EModelEndpoint.agents },
      config: { endpoints: { [EModelEndpoint.agents]: {} } },
    },
    res: {},
    agent: {
      id: 'agent-123',
      endpoint: EModelEndpoint.openAI,
      provider: EModelEndpoint.openAI,
      instructions: 'Base agent instructions',
      model_parameters: { model: 'gpt-4' },
      tools: [],
    },
    endpoint: EModelEndpoint.agents,
    endpointTokenConfig: {},
    eventHandlers: {},
    contentParts: [],
    collectedUsage: [],
    artifactPromises: [],
    primeInvokedSkills,
  });
  client.conversationId = conversationId;
  client.responseMessageId = 'response-123';
  client.parentMessageId = 'u2';
  client.maxContextTokens = 4096;
  client.recordCollectedUsage = jest.fn().mockResolvedValue();
  return client;
}

async function resume(client, seedContent) {
  const job = await GenerationJobManager.createJob(conversationId, userId, conversationId);
  client.jobCreatedAt = job.createdAt;
  mockCreateRun.mockResolvedValueOnce({
    Graph: null,
    resume: jest.fn().mockResolvedValue(),
    processStream: jest.fn().mockResolvedValue(),
    getCalibrationRatio: jest.fn(() => 0),
    getInterrupt: jest.fn(() => undefined),
  });
  await client.resumeCompletion({
    resumeValue: { answer: 'yes' },
    seedContent,
    checkpointNamespace: 'resume-skills',
  });
}

describe('AgentClient.resumeCompletion skill priming', () => {
  let getMessages;

  beforeEach(() => {
    jest.clearAllMocks();
    getMessages = jest.spyOn(db, 'getMessages');
  });

  afterEach(() => {
    getMessages.mockRestore();
  });

  it("primes the paused reply's skills and those invoked earlier on its branch", async () => {
    const primeInvokedSkills = jest.fn().mockResolvedValue({ initialSessions: new Map() });
    const seedContent = [skillCall('paused-skill')];

    await resume(makeClient(primeInvokedSkills), seedContent);

    expect(primeInvokedSkills).toHaveBeenCalledTimes(1);
    expect(primeInvokedSkills).toHaveBeenCalledWith(
      [{ role: 'assistant', content: seedContent }],
      ['earlier-skill'],
    );
    expect(mockCreateRun).toHaveBeenCalledTimes(1);
  });

  it("keeps priming the paused reply's skills when the branch cannot be read", async () => {
    getMessages.mockRejectedValueOnce(new Error('read failed'));
    const primeInvokedSkills = jest.fn().mockResolvedValue({ initialSessions: new Map() });
    const seedContent = [skillCall('paused-skill')];

    await resume(makeClient(primeInvokedSkills), seedContent);

    expect(primeInvokedSkills).toHaveBeenCalledWith(
      [{ role: 'assistant', content: seedContent }],
      [],
    );
    expect(mockCreateRun).toHaveBeenCalledTimes(1);
  });

  it('does not read the branch when skills are not enabled for the run', async () => {
    await resume(makeClient(undefined), [skillCall('paused-skill')]);

    expect(getMessages).not.toHaveBeenCalled();
    expect(mockCreateRun).toHaveBeenCalledTimes(1);
  });
});

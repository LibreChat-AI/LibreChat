const mockCreateRun = jest.fn();

/** The two external boundaries: `createRun` builds the provider-backed graph, and the MCP
 *  manager is the app's connection to MCP servers, created at startup. Everything else, the
 *  database and the job store included, runs as in production. */
jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  createRun: (...args) => mockCreateRun(...args),
  createRunLoop: (graph) =>
    jest.requireActual('@librechat/api').createRunLoop(graph, { createRun: mockCreateRun }),
}));
jest.mock('~/config', () => ({
  ...jest.requireActual('~/config'),
  getMCPManager: jest.fn(() => ({ formatInstructionsForContext: jest.fn().mockResolvedValue('') })),
}));

const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { EModelEndpoint } = require('librechat-data-provider');
const { GenerationJobManager } = require('@librechat/api');
const { asTurn } = require('../../../../test/helpers/turn');
require('~/db/models');
const db = require('~/models');
const AgentClient = require('../client');

const userId = new mongoose.Types.ObjectId().toString();

const skillCall = (skillName) => ({
  type: 'tool_call',
  tool_call: { id: `call-${skillName}`, name: 'skill', args: JSON.stringify({ skillName }) },
});

/** An `ask_user_question` interrupt, as the SDK reports a pause. */
const askInterrupt = (id) => ({
  interruptId: `interrupt-${id}`,
  payload: {
    type: 'ask_user_question',
    question: { question: 'Which environment?' },
    tool_call_id: `call-ask-${id}`,
  },
});

/** A rebuilt run whose stream ends, then reports `interrupt` (or none) as the SDK does. */
function mockRun(interrupt) {
  const run = {
    Graph: null,
    resume: jest.fn().mockResolvedValue(),
    processStream: jest.fn().mockResolvedValue(),
    getCalibrationRatio: jest.fn(() => 0),
    getInterrupt: jest.fn(() => interrupt),
  };
  mockCreateRun.mockResolvedValueOnce(run);
  return run;
}

let mongoServer;
let counter = 0;

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
});

afterAll(async () => {
  await GenerationJobManager.destroy();
  await mongoose.disconnect();
  await mongoServer.stop();
});

function makeClient(primeInvokedSkills) {
  const conversationId = `convo-resume-skills-${++counter}`;
  const client = new AgentClient({
    req: {
      /** The resumable stream is keyed by the conversation, as in `request.js`. */
      ...asTurn({ streamId: conversationId }),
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
  client.responseMessageId = `response-${counter}`;
  client.parentMessageId = 'u2';
  client.maxContextTokens = 4096;
  client.recordCollectedUsage = jest.fn().mockResolvedValue();
  return client;
}

async function startJob(client) {
  const job = await GenerationJobManager.createJob(
    client.conversationId,
    userId,
    client.conversationId,
  );
  client.jobCreatedAt = job.createdAt;
}

async function resume(client, { seedContent, invokedSkills, interrupt, pause }) {
  const run = mockRun(interrupt);
  await client.resumeCompletion({
    resumeValue: { answer: 'staging' },
    seedContent,
    invokedSkills,
    pause,
    checkpointNamespace: 'resume-skills',
  });
  return run;
}

describe('AgentClient skill priming across a HITL pause', () => {
  let getMessages;

  beforeEach(() => {
    jest.clearAllMocks();
    getMessages = jest.spyOn(db, 'getMessages');
  });

  afterEach(() => {
    getMessages.mockRestore();
  });

  it('stores the skills the turn primed from its branch on the paused job', async () => {
    const primeInvokedSkills = jest.fn().mockResolvedValue({
      skills: new Map([['earlier-skill', 'earlier body']]),
      initialSessions: new Map(),
    });
    const client = makeClient(primeInvokedSkills);
    await startJob(client);
    mockRun(askInterrupt('first'));

    await client.chatCompletion({ payload: [{ role: 'user', content: 'Deploy it' }] });

    const job = await GenerationJobManager.getJob(client.conversationId);
    expect(job?.status).toBe('requires_action');
    expect(job?.metadata.invokedSkills).toEqual(['earlier-skill']);
  });

  /** Tools recognise a call that runs again by these ids, so a resumed batch publishes once. */
  it('gives the resumed run the response and conversation ids of the paused one', async () => {
    const client = makeClient(jest.fn().mockResolvedValue({ initialSessions: new Map() }));
    await startJob(client);
    const paused = mockRun(askInterrupt('first'));
    await client.chatCompletion({ payload: [{ role: 'user', content: 'Deploy it' }] });
    const resumed = await resume(client, { seedContent: [], invokedSkills: [] });

    const ids = { messageId: client.responseMessageId, conversationId: client.conversationId };
    const configOf = ([, config]) => config.configurable.requestBody;
    expect(configOf(paused.processStream.mock.calls[0])).toMatchObject(ids);
    expect(configOf(resumed.resume.mock.calls[0])).toMatchObject(ids);
    expect(mockCreateRun.mock.calls.map(([options]) => options.runId)).toEqual([
      ids.messageId,
      ids.messageId,
    ]);
  });

  /** A remote worker can only run an approved call with the arguments that the person was shown. */
  it('gives the resumed run the question that was answered', async () => {
    const client = makeClient(jest.fn().mockResolvedValue({ initialSessions: new Map() }));
    await startJob(client);
    const pause = {
      type: 'tool_approval',
      action_requests: [{ tool_call_id: 'call-1', name: 'drop', arguments: { id: 1 } }],
      review_configs: [],
    };
    await resume(client, { seedContent: [], invokedSkills: [], pause });
    expect(mockCreateRun.mock.calls[0][0].sdkResumeState).toEqual({
      content: [],
      steps: [],
      pause,
    });
  });

  it("primes the paused turn's skills and the stored ones without reading the conversation", async () => {
    const primeInvokedSkills = jest.fn().mockResolvedValue({ initialSessions: new Map() });
    const client = makeClient(primeInvokedSkills);
    await startJob(client);
    const seedContent = [skillCall('paused-skill')];

    await resume(client, { seedContent, invokedSkills: ['earlier-skill'] });

    expect(primeInvokedSkills).toHaveBeenCalledWith(
      [{ role: 'assistant', content: seedContent }],
      ['earlier-skill', 'paused-skill'],
    );
    expect(getMessages).not.toHaveBeenCalled();
    expect(mockCreateRun).toHaveBeenCalledTimes(1);
  });

  it('stores the same skills again when the resumed run pauses again', async () => {
    const primeInvokedSkills = jest.fn().mockResolvedValue({ initialSessions: new Map() });
    const client = makeClient(primeInvokedSkills);
    await startJob(client);

    await resume(client, {
      seedContent: [skillCall('paused-skill')],
      invokedSkills: ['earlier-skill'],
      interrupt: askInterrupt('second'),
    });

    const job = await GenerationJobManager.getJob(client.conversationId);
    expect(job?.status).toBe('requires_action');
    expect(job?.metadata.invokedSkills).toEqual(['earlier-skill']);
  });

  it("primes the paused turn's skills alone for a job paused without stored names", async () => {
    const primeInvokedSkills = jest.fn().mockResolvedValue({ initialSessions: new Map() });
    const client = makeClient(primeInvokedSkills);
    await startJob(client);
    const seedContent = [skillCall('paused-skill')];

    await resume(client, { seedContent, invokedSkills: undefined });

    expect(primeInvokedSkills).toHaveBeenCalledWith(
      [{ role: 'assistant', content: seedContent }],
      ['paused-skill'],
    );
    expect(getMessages).not.toHaveBeenCalled();
  });
});

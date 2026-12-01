const mockCreateRun = jest.fn();
const mockFormatInstructions = jest.fn().mockResolvedValue('');

jest.mock('@librechat/agents', () => ({
  ...jest.requireActual('@librechat/agents'),
  createMetadataAggregator: () => ({ handleLLMEnd: jest.fn(), collected: [] }),
}));

jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  checkAccess: jest.fn(),
  createRun: (...args) => mockCreateRun(...args),
  createCachedTokenCounter: jest.fn(async () => jest.fn(() => 1)),
  getAgentCheckpointer: jest.fn(),
  hasDurableAgentInterruptCheckpoint: jest.fn().mockResolvedValue(true),
  initializeAgent: jest.fn(),
  isHITLEnabled: jest.fn(() => false),
  loadAgent: jest.fn(),
  maybePrewarmCodeSandbox: jest.fn(),
}));

jest.mock('~/server/services/Config', () => ({ getMCPServerTools: jest.fn() }));
jest.mock('~/server/services/MCP', () => ({
  resolveConfigServers: jest.fn().mockResolvedValue({}),
}));
jest.mock('~/models', () => ({
  bulkInsertTransactions: jest.fn(),
  getCacheMultiplier: jest.fn(),
  getAgent: jest.fn(),
  getMultiplier: jest.fn(),
  getFiles: jest.fn(),
  getMessages: jest.fn(),
  getRoleByName: jest.fn(),
  getUserMemories: jest.fn(),
  getFormattedMemories: jest.fn(),
  isAgentTriggerPrincipalActive: jest.fn().mockResolvedValue(true),
  spendStructuredTokens: jest.fn(),
  spendTokens: jest.fn(),
  updateBalance: jest.fn(),
}));
jest.mock('~/config', () => ({
  getMCPManager: jest.fn(() => ({ formatInstructionsForContext: mockFormatInstructions })),
}));

const { Constants, EModelEndpoint } = require('librechat-data-provider');
const { getMessages } = require('~/models');
const AgentClient = require('../client');
const { BRANCH_SKILL_SELECT, GenerationJobManager } = jest.requireActual('@librechat/api');

const skillCall = (skillName) => ({
  type: 'tool_call',
  tool_call: { id: `call-${skillName}`, name: 'skill', args: JSON.stringify({ skillName }) },
});

/**
 * u1 ─ a1 (earlier-skill) ─ u2   <- the paused turn's user message
 *  └─ a1b (sibling-skill)
 */
const storedBranch = [
  { messageId: 'u1', parentMessageId: Constants.NO_PARENT, isCreatedByUser: true, content: [] },
  { messageId: 'a1', parentMessageId: 'u1', content: [skillCall('earlier-skill')] },
  { messageId: 'u2', parentMessageId: 'a1', isCreatedByUser: true, content: [] },
  { messageId: 'a1b', parentMessageId: 'u1', content: [skillCall('sibling-skill')] },
];

function makeClient(primeInvokedSkills) {
  const client = new AgentClient({
    req: {
      user: { id: 'user-123' },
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
  client.conversationId = 'convo-skills';
  client.responseMessageId = 'response-123';
  client.parentMessageId = 'u2';
  client.maxContextTokens = 4096;
  client.recordCollectedUsage = jest.fn().mockResolvedValue();
  return client;
}

async function resume(client, seedContent) {
  const job = await GenerationJobManager.createJob('convo-skills', 'user-123', 'convo-skills');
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
  afterAll(async () => {
    await GenerationJobManager.destroy();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    getMessages.mockResolvedValue(storedBranch);
  });

  it("primes the paused reply's skills and those invoked earlier on its branch", async () => {
    const primeInvokedSkills = jest.fn().mockResolvedValue({ initialSessions: new Map() });
    const seedContent = [skillCall('paused-skill')];

    await resume(makeClient(primeInvokedSkills), seedContent);

    expect(getMessages).toHaveBeenCalledWith(
      { conversationId: 'convo-skills', user: 'user-123' },
      BRANCH_SKILL_SELECT,
    );
    expect(primeInvokedSkills).toHaveBeenCalledTimes(1);
    expect(primeInvokedSkills).toHaveBeenCalledWith(
      [{ role: 'assistant', content: seedContent }],
      ['earlier-skill'],
    );
  });

  it("keeps priming the paused reply's skills when the branch cannot be read", async () => {
    getMessages.mockRejectedValue(new Error('read failed'));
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

    expect(getMessages).not.toHaveBeenCalledWith(expect.anything(), BRANCH_SKILL_SELECT);
    expect(mockCreateRun).toHaveBeenCalledTimes(1);
  });
});

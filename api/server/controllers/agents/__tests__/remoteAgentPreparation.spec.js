const mongoose = require('mongoose');
const { FakeChatModel } = require('@librechat/agents');
const {
  assertAgentModelAllowed,
  convertInputToMessages,
  createAgentRunEnvelope,
  createRemoteAgentToolLoader,
  createRun,
  executeAgentRun,
  executeRemoteAgentModel,
  getBalanceConfig,
  getTransactionsConfig,
  createSubagentUsageSink,
  GenerationJobManagerClass,
  InMemoryJobStore,
  initializeAgent,
  prepareOpenAIRunPrompt,
  prepareRemoteAgentRun,
  prepareResponseRunPrompt,
  resolveAdmittedCodeEnvironmentDecision,
  resolveApiConversationProject,
  scopeRemoteAgentUser,
} = require('@librechat/api');

const principal = { id: 'fixture-owner', tenantId: 'fixture-tenant', role: 'USER' };
const conversationId = 'fixture-conversation';
const agent = {
  id: 'agent_fixture',
  model: 'gpt-4o-mini',
  provider: 'openAI',
  tools: [],
  model_parameters: { model: 'gpt-4o-mini' },
};
const appConfig = {
  endpoints: { agents: { allowedProviders: ['openAI'] } },
  interfaceConfig: {},
  fileConfig: {},
};
const facts = { user: principal, appConfig, conversationId };
const initServices = {
  getProjectFiles: async () => [],
  getFiles: async () => [],
  getConvoFiles: async () => [],
  recordFilesUsage: async () => {},
  getUserKey: async () => null,
  getUserKeyValues: async () => [],
  getToolFilesByIds: async () => [],
};

function makeEnvelope(protocol) {
  const payload =
    protocol === 'responses'
      ? { model: agent.id, input: 'hello', previous_response_id: 'resp_fixture' }
      : {
          model: agent.id,
          messages: [{ role: 'user', content: 'hello' }],
          conversation_id: conversationId,
        };
  return createAgentRunEnvelope({
    protocol,
    principal,
    receivedAt: 10000,
    requestId: 'fixture-request',
    payload,
  });
}

describe('remote agent preparation without HTTP', () => {
  let manager;
  afterEach(async () => {
    await manager?.destroy();
    manager = undefined;
  });
  const priorKey = process.env.OPENAI_API_KEY;
  beforeAll(() => {
    process.env.OPENAI_API_KEY = 'fixture';
  });
  afterAll(() => {
    if (priorKey === undefined) {
      delete process.env.OPENAI_API_KEY;
    } else {
      process.env.OPENAI_API_KEY = priorKey;
    }
  });

  it.each(['chat.completions', 'responses'])(
    'initializes and runs an owner-scoped %s continuation',
    async (protocol) => {
      const envelope = makeEnvelope(protocol);
      const getAgent = jest.fn().mockResolvedValue(agent);
      const getConvo = jest
        .fn()
        .mockResolvedValue({ conversationId, user: principal.id, tenantId: principal.tenantId });
      const getEndpointModels = jest.fn(async (endpoint) => ({ [endpoint]: [agent.model] }));
      const readDecision = jest.fn();
      const runId = 'fixture-run';
      manager = new GenerationJobManagerClass({
        jobStore: new InMemoryJobStore({ ttlAfterComplete: 60000 }),
        cleanupOnComplete: false,
      });
      manager.initialize();
      const ownerActive = jest.fn(async () => true);
      await executeAgentRun(
        {
          envelope,
          runId,
          conversationId,
          isPrincipalActive: ownerActive,
          execute: async (execution) => {
            const { signal } = execution;
            const preparation = await prepareRemoteAgentRun(envelope, facts, {
              getAgent,
              resolveConversation: (query) =>
                resolveApiConversationProject(query, {
                  getConvo,
                  getChatProject: async () => null,
                  getProjectFiles: async () => [],
                  logger: console,
                  logPrefix: '[test]',
                }),
              assertModelAllowed: (savedAgent) =>
                assertAgentModelAllowed({ agent: savedAgent, getEndpointModels }),
              resolveEnvironment: (conversation) =>
                resolveAdmittedCodeEnvironmentDecision({
                  appConfig,
                  conversation,
                  conversationId,
                  readDecision,
                }),
            });
            expect(preparation.ok).toBe(true);
            expect(getAgent).toHaveBeenCalledWith({ id: agent.id });
            expect(getConvo.mock.calls[0].slice(0, 2)).toEqual([principal.id, conversationId]);
            expect(getEndpointModels).toHaveBeenCalledTimes(1);
            expect(readDecision).not.toHaveBeenCalled();
            const loadTools = createRemoteAgentToolLoader(
              { signal, unattended: false },
              async () => ({
                tools: [],
                toolDefinitions: [],
              }),
            );
            const config = await initializeAgent(
              {
                runtime: preparation.runtime,
                agent: preparation.agent,
                loadTools,
                signal,
                conversationId,
                endpointOption: { endpoint: 'openAI' },
                allowedProviders: new Set(['openAI']),
                isInitialAgent: true,
              },
              initServices,
            );
            const submitted =
              protocol === 'responses' ? convertInputToMessages(envelope.payload.input) : [];
            const prompt =
              protocol === 'responses'
                ? prepareResponseRunPrompt({
                    primaryConfig: config,
                    handoffAgents: [],
                    modelBoundAgents: [config],
                    previousMessages: [],
                    submitted,
                    inputMessages: submitted,
                  })
                : prepareOpenAIRunPrompt({
                    primaryConfig: config,
                    handoffAgents: [],
                    messages: envelope.payload.messages,
                  });
            const messages = prompt.formattedMessages;
            const reply = 'prepared ' + protocol;
            const recordCollectedUsage = jest.fn(async () => undefined);
            const run = await executeRemoteAgentModel(
              {
                principal: envelope.principal,
                runtime: preparation.runtime,
                runId,
                conversationId,
                execution,
                model: { agents: [config], messages, streaming: false, tokenCounter: () => 1 },
                messages,
                recursionLimit: 8,
                usage: { collectedUsage: [], model: agent.model },
                accounting: {},
                onUsageError: jest.fn(),
                onToolError: jest.fn(),
              },
              {
                createRun: async (options) => {
                  expect(options).toMatchObject({
                    runId,
                    user: { id: principal.id },
                    tenantId: principal.tenantId,
                    traceContext: { endpoint: 'agents' },
                  });
                  const graph = await createRun(options);
                  graph.Graph.overrideModel = new FakeChatModel({ responses: [reply], sleep: 1 });
                  return graph;
                },
                recordCollectedUsage,
                createSubagentUsageSink,
                getBalanceConfig,
                getTransactionsConfig,
              },
            );
            expect(recordCollectedUsage).toHaveBeenCalledWith(
              {},
              expect.objectContaining({
                user: principal.id,
                conversationId,
                messageId: runId,
                context: 'message',
              }),
            );
            expect(JSON.stringify(run.getRunMessages())).toContain(reply);
          },
        },
        { manager },
      );
      expect(ownerActive).toHaveBeenCalledWith(principal.id);
      expect(await manager.getJob(runId)).toMatchObject({
        status: 'complete',
        metadata: { userId: principal.id, agent_id: agent.id, endpoint: protocol },
      });
    },
  );

  it.each([
    { id: 'another', tenantId: principal.tenantId },
    { id: principal.id, tenantId: 'another' },
    { ...principal, role: 'ADMIN' },
  ])('rejects a mismatched SDK user before constructing the graph', async (user) => {
    const createRun = jest.fn();
    await expect(
      executeRemoteAgentModel(
        {
          principal: makeEnvelope('responses').principal,
          runtime: { user },
          execution: {},
          model: {},
          usage: {},
        },
        { createRun },
      ),
    ).rejects.toThrow('does not match the admitted principal');
    expect(createRun).not.toHaveBeenCalled();
  });

  it('records a billable event once when the provider aborts after producing usage', async () => {
    const failure = new Error('provider interruption');
    const collectedUsage = [];
    const processStream = jest.fn(async (_input, config) => {
      expect(config.configurable.user).toBe(graphUser);
      collectedUsage.push({ input_tokens: 5, output_tokens: 2 });
      throw failure;
    });
    let graphUser;
    const createRun = jest.fn(async ({ user }) => {
      graphUser = user;
      return { processStream };
    });
    const recordCollectedUsage = jest.fn(async () => {});
    const writes = [];
    await expect(
      executeRemoteAgentModel(
        {
          principal: makeEnvelope('responses').principal,
          runtime: { user: principal },
          conversationId,
          runId: 'aborted-turn',
          execution: { signal: new AbortController().signal, track: (write) => writes.push(write) },
          model: {},
          messages: [],
          usage: { collectedUsage },
          accounting: {},
          onUsageError: jest.fn(),
          onToolError: jest.fn(),
        },
        {
          createRun,
          recordCollectedUsage,
          createSubagentUsageSink,
          getBalanceConfig,
          getTransactionsConfig,
        },
      ),
    ).rejects.toBe(failure);
    await Promise.all(writes);
    expect(recordCollectedUsage).toHaveBeenCalledTimes(1);
    expect(recordCollectedUsage.mock.calls[0][1]).toMatchObject({
      collectedUsage: [{ input_tokens: 5, output_tokens: 2 }],
      messageId: 'aborted-turn',
    });
  });

  it('rejects runtime credentials for another user before the first lookup', async () => {
    const getAgent = jest.fn();
    await expect(
      prepareRemoteAgentRun(
        makeEnvelope('responses'),
        {
          ...facts,
          user: { ...principal, id: 'other-user' },
        },
        { getAgent },
      ),
    ).rejects.toThrow('Remote agent runtime user does not match the admitted principal');
    expect(getAgent).not.toHaveBeenCalled();
  });

  it('rejects a matching user ID in a different tenant before the first database read', async () => {
    const getAgent = jest.fn();
    const resolveConversation = jest.fn();
    await expect(
      prepareRemoteAgentRun(
        makeEnvelope('responses'),
        {
          ...facts,
          user: { ...principal, tenantId: 'different' },
        },
        { getAgent, resolveConversation },
      ),
    ).rejects.toThrow('runtime tenant does not match');
    expect(getAgent).not.toHaveBeenCalled();
    expect(resolveConversation).not.toHaveBeenCalled();
  });

  it('uses the trusted override for owner lookup and the downstream runtime without mutating the stored profile', async () => {
    const storedUser = {
      ...principal,
      tenantId: 'stored',
      federatedTokens: { access_token: 'fixture-token' },
    };
    const user = scopeRemoteAgentUser(storedUser, principal.tenantId);
    const resolveConversation = jest.fn(async () => ({
      ok: true,
      conversation: { conversationId },
      context: null,
    }));
    const prepared = await prepareRemoteAgentRun(
      makeEnvelope('responses'),
      { ...facts, user },
      {
        getAgent: async () => agent,
        resolveConversation,
        assertModelAllowed: async () => {},
        resolveEnvironment: async (conversation) => ({ decision: {}, conversation }),
      },
    );
    expect(resolveConversation).toHaveBeenCalledWith(
      expect.objectContaining({ userId: principal.id, tenantId: principal.tenantId }),
    );
    expect(prepared.runtime.user).toMatchObject({
      id: principal.id,
      tenantId: principal.tenantId,
      federatedTokens: storedUser.federatedTokens,
    });
    expect(storedUser.tenantId).toBe('stored');
  });

  it('detaches a hydrated account and keeps its virtual identity and runtime credentials', () => {
    const schema = new mongoose.Schema({ tenantId: String, email: String });
    const db = mongoose.createConnection();
    const Account = db.model('RemoteAgentTenantFixture', schema);
    const stored = new Account({ tenantId: 'stored', email: 'owner@example.test' });
    stored.federatedTokens = { access_token: 'fixture-token' };
    stored.openidTokens = { refreshToken: 'fixture-refresh' };
    const scoped = scopeRemoteAgentUser(stored, 'override');
    expect(scoped).toMatchObject({
      id: stored.id,
      email: stored.email,
      tenantId: 'override',
      federatedTokens: stored.federatedTokens,
      openidTokens: stored.openidTokens,
    });
    expect(stored.tenantId).toBe('stored');
    return db.destroy();
  });

  it('returns the owner denial even when the speculative agent lookup rejects', async () => {
    const denied = {
      ok: false,
      status: 404,
      reason: 'not_found',
      message: 'Conversation not found',
    };
    const assertModelAllowed = jest.fn();
    const resolveEnvironment = jest.fn();
    const result = await prepareRemoteAgentRun(makeEnvelope('responses'), facts, {
      getAgent: async () => {
        throw Error('unavailable');
      },
      resolveConversation: async () => denied,
      assertModelAllowed,
      resolveEnvironment,
    });
    expect(result).toBe(denied);
    expect(assertModelAllowed).not.toHaveBeenCalled();
    expect(resolveEnvironment).not.toHaveBeenCalled();
  });
});

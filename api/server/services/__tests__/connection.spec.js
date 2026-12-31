const { createServer } = require('http');
const mongoose = require('mongoose');
const { AppService } = require('@librechat/data-schemas');
const { MongoMemoryServer } = require('mongodb-memory-server');
const {
  createRun,
  processMCPEnv,
  captureRunPendingAction,
  toReviewedToolApprovals,
  createToolExecuteHandler,
  createMCPRuntimeRequestBody,
} = require('@librechat/api');
const {
  Constants,
  GraphEvents,
  InMemorySubagentTaskStore,
  createBashProgrammaticToolCallingTool,
} = require('@librechat/agents');
const { AIMessageChunk, HumanMessage } = require('@librechat/agents/langchain/messages');
const { EModelEndpoint, agentsEndpointSchema } = require('librechat-data-provider');

/**
 * A tool of a server from the configuration, brought by a skill of a plugin. The person is asked
 * about it as the agent is set up, and it is loaded again for each call. Both run here as in the
 * app, up to the call to the server.
 */

const mockCallTool = jest.fn();
const mockServers = {};
const mockEntry = {
  find_mcp_docs: {
    type: 'function',
    function: {
      name: 'find_mcp_docs',
      description: 'Finds a word',
      parameters: { type: 'object', properties: { word: { type: 'string' } } },
    },
  },
};
let mockAppConfig;

jest.mock('~/server/services/Config', () => ({
  getAppConfig: jest.fn(async () => mockAppConfig),
  getEndpointsConfig: jest.fn(async () => mockAppConfig.endpoints),
  getMCPServerTools: jest.fn(async () => mockEntry),
  getCachedTools: jest.fn(async () => null),
}));
jest.mock('~/models', () => ({
  ...jest.requireActual('~/models'),
  getRoleByName: jest.fn(async () => ({
    name: 'USER',
    permissions: { MCP_SERVERS: { USE: true }, RUN_CODE: { USE: true } },
  })),
  findPluginAuthsByKeys: jest.fn(async () => []),
}));
jest.mock('~/config', () => ({
  ...jest.requireActual('~/config'),
  getFlowStateManager: jest.fn(() => ({ getFlowState: async () => undefined })),
  getMCPManager: jest.fn(() => ({ callTool: mockCallTool })),
  getMCPServersRegistry: jest.fn(() => ({
    getServerConfig: async (name) => mockServers[name],
    getAllServerConfigs: async () => mockServers,
    ensureConfigServers: async () => mockServers,
  })),
}));

const { loadAgentTools, loadToolsForExecution } = require('../ToolService');

const TOOL = 'find_mcp_docs';
const TASK = 'Find it.';
let api;
let mongo;
let baseUrl;
let calls = 0;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  const base = await AppService({ config: {} });
  mockAppConfig = {
    ...base,
    mcpConfig: mockServers,
    endpoints: {
      ...base.endpoints,
      [EModelEndpoint.agents]: agentsEndpointSchema.parse({}),
    },
  };
  /** Stands in for the Code API: a program calls the tool once and ends. */
  api = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => {
      const isOver = JSON.parse(body).tool_results != null;
      response.setHeader('content-type', 'application/json');
      response.end(
        JSON.stringify({
          session_id: 's',
          ...(isOver
            ? { status: 'completed', stdout: 'done' }
            : {
                status: 'tool_call_required',
                continuation_token: 'next',
                tool_calls: [{ id: 'inner', name: TOOL, input: { word: 'blue' } }],
              }),
        }),
      );
    });
  });
  await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${api.address().port}`;
});

afterAll(async () => {
  await new Promise((resolve) => api.close(resolve));
  await mongoose.disconnect();
  await mongo.stop();
});

const server = (headers = {}) => ({
  type: 'streamable-http',
  source: 'yaml',
  url: 'https://docs.example.test/mcp',
  requiresOAuth: false,
  headers: { 'X-Fixed': 'one', ...headers },
});

const code = {
  name: Constants.BASH_PROGRAMMATIC_TOOL_CALLING,
  description: 'Runs code',
  parameters: { type: 'object', properties: { code: { type: 'string' } }, required: ['code'] },
};
const find = (more) => ({ id: `find-${++calls}`, name: TOOL, args: { word: 'blue', ...more } });
const program = () => ({ id: `code-${++calls}`, name: code.name, args: { code: TOOL } });
const copy = (more) => ({
  id: `task-${++calls}`,
  name: Constants.SUBAGENT,
  args: { description: TASK, subagent_type: 'self', ...more },
});

/**
 * One reply. `isKept`: the person allowed the tool for good before. Else they approve each card, and
 * a new request goes on. `change` runs between the setup of the agent and the call.
 */
async function reply({ steps, isKept = false, isFirst = true, change = () => {}, user = {} }) {
  const chat = `chat-${++calls}`;
  const req = {
    user: { id: 'ann', role: 'USER', provider: 'openid', openidId: 'ann-1', ...user },
    config: mockAppConfig,
    /** Of a new chat the browser knows no id. */
    body: { conversationId: isFirst ? null : chat, parentMessageId: isFirst ? null : 'earlier' },
  };
  /** Once for the reply, and stored for the time it is paused. */
  const requestBody = createMCPRuntimeRequestBody({
    messageId: `reply-${calls}`,
    conversationId: chat,
    parentMessageId: `question-${calls}`,
  });
  mockCallTool.mockReset();
  mockCallTool.mockImplementation(async (sent) => {
    /** What the server gets. */
    const { headers, url } = processMCPEnv({
      options: sent.serverConfig,
      user: sent.user,
      body: sent.requestBody,
    });
    mockCallTool.sent.push({ headers, url });
    return ['found', undefined];
  });
  mockCallTool.sent = [];

  const left = [...steps];
  const read = [];
  let ended = 0;
  const isDetached = steps[0].args.subagent_type && steps[0].args.run_in_background;
  const model = {
    invoke: async (prompt) => {
      const seen = prompt.map(({ content }) => JSON.stringify(content)).join('\n');
      read.push(seen);
      const isOver = isDetached && read.length > 1 && !seen.includes(TASK);
      const call = isOver ? undefined : left.shift();
      ended += call ? 0 : 1;
      return call
        ? new AIMessageChunk({ content: '', tool_calls: [call] })
        : new AIMessageChunk('Done.');
    },
  };
  const messages = [new HumanMessage('Find the word.')];
  const store = new InMemorySubagentTaskStore();

  const build = async (reviewedToolApprovals) => {
    const res = { on: () => {}, once: () => {}, headersSent: false };
    const stored = {
      id: 'agent_main',
      name: 'Main',
      provider: 'openAI',
      endpoint: 'openAI',
      model: 'scripted',
      tools: [TOOL],
    };
    const loaded = await loadAgentTools({ req, res, agent: stored, requestBody });
    const [definition] = loaded.toolDefinitions;
    expect(definition.name).toBe(TOOL);
    definition.allowed_callers = ['direct', 'code_execution'];
    await change(req);
    const toolRegistry = new Map([[TOOL, definition]]);
    const run = await createRun({
      runId: requestBody.messageId,
      messages,
      requestBody,
      conversationId: chat,
      signal: new AbortController().signal,
      streaming: false,
      hitlCapable: true,
      user: req.user,
      appConfig: mockAppConfig,
      reviewedToolApprovals,
      subagentTasks: { store, scopeId: chat },
      toolApprovalStorage: {
        getToolApprovalGrants: async (_scope, grants) =>
          grants.map(({ binding }) => ({ binding, approved: isKept, oauthEpoch: null })),
      },
      agents: [
        {
          ...stored,
          tools: [],
          toolContextMap: {},
          toolRegistry,
          toolDefinitions: [code, definition],
          maxContextTokens: 100_000,
          subagents: { enabled: true, allowSelf: true },
          model_parameters: { model: 'scripted', apiKey: 'unused' },
          pluginTools: {
            own: [],
            added: new Map([
              [TOOL, { group: TOOL, plugin: 'Kit', skills: [{ id: 's', pluginId: 'kit' }] }],
            ]),
          },
        },
      ],
      customHandlers: {
        [GraphEvents.ON_TOOL_EXECUTE]: createToolExecuteHandler({
          loadTools: async (toolNames) => {
            const result = await loadToolsForExecution({
              req,
              res,
              agent: stored,
              requestBody,
              toolRegistry,
              conversationId: chat,
              backgroundToolNames: [TOOL],
              /** A program is given the tools it may call. */
              toolNames: toolNames.map((name) => (name === code.name ? TOOL : name)),
              mcpAvailableTools: loaded.mcpAvailableTools,
              userMCPAuthMap: loaded.userMCPAuthMap,
            });
            return {
              loadedTools: [
                ...result.loadedTools,
                createBashProgrammaticToolCallingTool({ baseUrl }),
              ],
              configurable: { ...result.configurable, toolRegistry },
            };
          },
        }),
      },
    });
    run.Graph.overrideModel = model;
    run.Graph.setSubagentModelOverride(model);
    return run;
  };

  const config = { configurable: { thread_id: chat, user_id: 'ann' }, version: 'v2' };
  let run = await build();
  await run.processStream({ messages }, config);
  let cards = 0;
  for (let paused = run.getInterrupt(); paused && cards < 5; paused = run.getInterrupt()) {
    cards += 1;
    const context = { streamId: chat, conversationId: chat, runId: 'r', responseMessageId: 'm' };
    const action = JSON.parse(
      JSON.stringify(
        captureRunPendingAction({ run, payload: paused.payload, agents: [], aliases: [], context }),
      ),
    );
    const ids = action.payload.action_requests.map((request) => request.tool_call_id);
    const decisions = ids.map((id) => ({ tool_call_id: id, decision: 'approve' }));
    run = await build(toReviewedToolApprovals(action, decisions));
    await run.resume(Object.fromEntries(ids.map((id) => [id, { type: 'approve' }])), config);
  }
  for (let i = 0; i < 300 && (isDetached ? ended < 2 : false); i += 1) {
    await new Promise((done) => setTimeout(done, 10));
  }
  /** One in the background is sent on its own time. */
  await new Promise((done) => setTimeout(done, 50));
  expect(left).toEqual([]);
  return { sent: mockCallTool.sent, read: read.join('\n'), cards };
}

const background = { run_in_background: true };
const isChanged = 'The connection to this server has changed';
/** Nothing of it is in a run that goes through. */
const refusal = /Error|has changed|unavailable/;

describe('a tool of a configured server that a plugin brings', () => {
  /** The first call waits for the yes, and the next one of the reply goes on without a card. */
  const asked = [
    ['the agent', () => [find(), find()]],
    ['a copy of the agent', () => [copy(), find(), find()]],
    ['a program', () => [find(), program()]],
    ['a call in the background', () => [find(background), find(background)]],
  ];

  describe.each([
    ['the chat', 'X-Chat', '{{LIBRECHAT_BODY_CONVERSATIONID}}', /^chat-\d+$/],
    ['the reply', 'X-Message', '{{LIBRECHAT_BODY_MESSAGEID}}', /^reply-\d+$/],
    ['the question', 'X-Parent', '{{LIBRECHAT_BODY_PARENTMESSAGEID}}', /^question-\d+$/],
    ['the agent', 'X-Agent', '{{LIBRECHAT_AGENT_ID}}', /^agent_main$/],
  ])('with the id of %s in a header', (_name, header, value, expected) => {
    describe.each([
      ['the first', true],
      ['a later', false],
    ])('in %s message of a chat', (_message, isFirst) => {
      it.each(asked)('is sent for %s after a yes', async (_who, steps) => {
        mockServers.docs = server({ [header]: value });
        const turn = await reply({ steps: steps(), isFirst });
        expect(turn.read).not.toMatch(refusal);
        expect(turn.cards).toBe(1);
        expect(turn.sent).toHaveLength(2);
        for (const { headers } of turn.sent) {
          expect(headers[header]).toMatch(expected);
        }
      });
    });
  });

  describe('that was allowed for good', () => {
    const ways = [
      ['the agent', () => [find()]],
      ['a copy of the agent', () => [copy(), find()]],
      ['a program', () => [program()]],
      ['a call in the background', () => [find(background)]],
      ['a copy in the background', () => [copy(background), find()]],
    ];

    it.each(ways)('is sent for %s without a card', async (_who, steps) => {
      mockServers.docs = server();
      const turn = await reply({ steps: steps(), isKept: true });
      expect(turn.read).not.toMatch(refusal);
      expect(turn).toMatchObject({ cards: 0, sent: [{ headers: { 'X-Fixed': 'one' } }] });
    });

    it.each(
      ways.flatMap(([who, steps]) => [
        [who, 'address', steps, { url: 'https://other.example.test/mcp' }],
        [who, 'fixed header', steps, { headers: { 'X-Fixed': 'two' } }],
      ]),
    )('is not sent for %s after the %s changed', async (_who, _what, steps, more) => {
      const change = () => (mockServers.docs = { ...server(), ...more });
      mockServers.docs = server();
      const turn = await reply({ steps: steps(), isKept: true, change });
      expect(turn).toMatchObject({ cards: 0, sent: [] });
    });
  });

  it.each([
    ['address', { url: 'https://other.example.test/mcp' }],
    ['fixed header', { headers: { 'X-Fixed': 'two', 'X-Agent': '{{LIBRECHAT_AGENT_ID}}' } }],
  ])('is not sent after a yes if the %s changed before the call', async (_what, more) => {
    const asIs = server({ 'X-Agent': '{{LIBRECHAT_AGENT_ID}}' });
    mockServers.docs = asIs;
    let setups = 0;
    /** The person is asked about the same server both times. It changes once the run goes on. */
    const change = () => {
      setups += 1;
      if (setups === 2) mockServers.docs = { ...asIs, ...more };
    };
    const turn = await reply({ steps: [find()], change });
    expect(turn).toMatchObject({ cards: 1, sent: [] });
    expect(turn.read).toContain(isChanged);
  });

  it.each(asked)('is sent for %s with the renewed sign-in of the company', async (_who, steps) => {
    mockServers.docs = server({ Authorization: 'Bearer {{LIBRECHAT_OPENID_ACCESS_TOKEN}}' });
    let renewals = 0;
    const renew = () => ({
      access_token: `token-${(renewals += 1)}`,
      expires_at: Math.floor(Date.now() / 1000) + 3600 + renewals,
    });
    const change = (req) => {
      req.user = { ...req.user, federatedTokens: renew() };
    };
    const user = { federatedTokens: renew() };
    const turn = await reply({ steps: steps(), change, user });
    expect(turn.read).not.toMatch(refusal);
    expect(turn.cards).toBe(1);
    expect(turn.sent.map(({ headers }) => headers.Authorization)).toEqual([
      'Bearer token-3',
      'Bearer token-3',
    ]);
  });
});

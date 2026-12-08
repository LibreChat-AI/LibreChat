const { EventEmitter } = require('node:events');
const { tenantStorage } = require('@librechat/data-schemas');
const {
  GenerationJobManager: jobs,
  createPrimaryAgentAccess,
  loadPrimaryAgent,
} = require('@librechat/api');
const db = require('~/models');
const BaseClient = require('~/app/clients/BaseClient');
const controller = require('../request');

const mockWire = jest.fn();
jest.mock('~/models', () => ({
  getMessages: jest.fn(async () => []),
  getConvo: jest.fn(async (user, conversationId) => ({ user, conversationId, tenantId: 'tenant' })),
  getRoleByName: jest.fn(async () => ({ permissions: { AGENTS: { USE: true } } })),
  saveMessage: jest.fn(),
  saveConvo: jest.fn(async (_ctx, convo) => ({ ...convo, title: 'Existing' })),
  appendConvoMessageReference: jest.fn(async () => ({})),
  stampConvoLastResponse: jest.fn(async () => ({})),
}));
jest.mock('~/cache', () => ({ logViolation: jest.fn() }));
jest.mock('~/server/cleanup', () => ({ disposeClient: jest.fn() }));
jest.mock('~/server/services/Files/strategies', () => ({}));
jest.mock('~/server/services/MCPRequestContext', () => ({
  getMCPRequestContext: jest.fn(),
  cleanupMCPRequestContextForReq: jest.fn(async () => {}),
}));
jest.mock('~/server/services/Schedules', () => ({}));
jest.mock('~/server/services/Events/settle', () => jest.fn(async () => true));
jest.mock('~/server/services/Endpoints/agents/eventChildLease', () => ({}));
jest.mock('~/server/services/Endpoints/agents/titles', () => ({}));
jest.mock('~/server/middleware', () => ({}));

const actor = { id: '0123456789abcdef01234567', tenantId: 'tenant', role: 'USER' };
const model = 'gpt-5.4-mini-2026-03-17';
const agent = {
  id: 'agent_bounded',
  tenantId: actor.tenantId,
  version: 1,
  model,
  instructions: 'Plain text only.',
  provider: 'openAI',
  text_only: true,
  model_parameters: {
    temperature: null,
    maxContextTokens: null,
    max_context_tokens: null,
    max_output_tokens: 100,
    top_p: null,
    frequency_penalty: null,
    presence_penalty: null,
    useResponsesApi: false,
  },
};
const text = 'Initial request';
const steer = 'Approved follow-up';
const cap = 410_000;
const methods = {
  getUserById: async () => ({ ...actor, _id: actor.id }),
  getAgent: async () => ({ ...agent, _id: 'fixture-agent-id' }),
  getRoleByName: db.getRoleByName,
  getUserPrincipals: async () => [{ principalType: 'user', principalId: actor.id }],
  findAccessibleResources: async () => ['fixture-agent-id'],
  getProjectFiles: async () => null,
  getUserKey: async () => '',
  getUserKeyValues: async () => ({}),
  getFiles: async () => [],
  getConvoFiles: async () => [],
  getToolFilesByIds: async () => [],
  recordFilesUsage: async () => {},
};

class Chat extends BaseClient {
  constructor(req) {
    super(undefined, { sender: 'Saved agent' });
    this.options = { req, agent, endpoint: 'agents', resendFiles: false };
    this.clientName = 'agents';
    this.contentParts = [];
    this.sendCompletion = jest.fn(async () => ({ completion: [{ type: 'text', text: 'Normal' }] }));
  }
  getSaveOptions() {
    return {};
  }
  getBuildMessagesOptions() {
    return {};
  }
  async buildMessages() {
    return { prompt: text, promptTokens: 12 };
  }
}

let env;
beforeEach(() => {
  env = process.env;
  process.env = { ...env, OPENAI_API_KEY: 'fixture' };
  for (const key of [
    'PROXY',
    'proxy',
    'HTTPS_PROXY',
    'HTTP_PROXY',
    'https_proxy',
    'http_proxy',
    'OPENAI_REVERSE_PROXY',
    'OPENAI_ORGANIZATION',
    'OPENAI_PROJECT',
  ])
    delete process.env[key];
});
afterEach(() => {
  process.env = env;
  jest.restoreAllMocks();
});
afterAll(async () => jobs.destroy());

const modes = [
  'complete',
  'lost-claim',
  'rejected-write',
  'ambiguous-write',
  'over-budget',
  'unsupported-transport',
  'disabled',
];

it.each(modes)(
  'owns bounded completion through canonical controller persistence: %s',
  async (mode) => {
    const conversationId = `bounded-${mode}`;
    const req = {
      user: actor,
      body: {
        conversationId,
        text,
        parentMessageId: 'existing-leaf',
        messageId: `user-${mode}`,
        generationProtocolVersion: 2,
        endpointOption: { endpoint: 'agents', agent_id: agent.id },
      },
      config: { balance: { enabled: false }, transactions: { enabled: false } },
    };
    const res = new EventEmitter();
    res.set = jest.fn();
    res.status = jest.fn(() => res);
    res.json = jest.fn(() => {
      res.headersSent = true;
      res.emit('finish');
      return res;
    });
    const writes = [];
    db.saveMessage.mockImplementation(async (_ctx, message, options) => {
      writes.push({ message, context: options?.context });
      if (options?.context?.endsWith('resumable response end')) {
        if (mode === 'rejected-write') throw new Error('write rejected');
        if (mode === 'ambiguous-write') return null;
      }
      return { ...message, _id: message.messageId };
    });
    const calls = [];
    mockWire.mockImplementation(async (request) => {
      const body = await request.json();
      calls.push(body);
      const chunk = {
        id: 'bounded-loopback',
        object: 'chat.completion.chunk',
        created: 1,
        model,
        choices: [
          {
            index: 0,
            delta: { role: 'assistant', content: `Answer ${calls.length}` },
            finish_reason: 'stop',
          },
        ],
      };
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
        headers: { 'content-type': 'text/event-stream' },
      });
    });
    const claim = jest.spyOn(jobs, 'claimTerminalJob');
    if (mode === 'lost-claim') claim.mockResolvedValueOnce(null);
    const publish = jest.spyOn(jobs, 'publishTerminalClaim');
    const drain = jobs.markProviderExecutionDrained.bind(jobs);
    let finish;
    const drained = new Promise((resolve) => {
      finish = resolve;
    });
    jest.spyOn(jobs, 'markProviderExecutionDrained').mockImplementation(async (...args) => {
      try {
        return await drain(...args);
      } finally {
        finish();
      }
    });
    const client = new Chat(req);
    let proof;
    let approvalId;
    const decision = jest.fn(async ({ approve, context, answer }) => {
      expect(context).toBe('fresh_text');
      expect(answer).toBe('Answer 1');
      expect(calls).toHaveLength(1);
      expect(claim).not.toHaveBeenCalled();
      proof = jobs.readLiveSteerExecution(conversationId);
      expect(proof).toMatchObject({
        userId: actor.id,
        tenantId: actor.tenantId,
        agentId: agent.id,
      });
      await expect(
        approve({ ...actor, id: 'other' }, steer, cap, Date.now() + 5_000),
      ).resolves.toMatchObject({ code: 'UNAUTHORIZED' });
      const approval = await approve(
        actor,
        steer,
        mode === 'over-budget' ? cap + 1 : cap,
        Date.now() + 5_000,
      );
      expect(approval.ok).toBe(true);
      await expect(approve(actor, steer, cap, Date.now() + 5_000)).resolves.toMatchObject({
        code: 'APPROVAL_USED',
      });
      approvalId = approval.approvalId;
      return { actor, approvalId, text: steer };
    });
    await tenantStorage.run({ tenantId: actor.tenantId, userId: actor.id }, async () => {
      req.params = {};
      Object.assign(req.body, { endpoint: 'agents', agent_id: agent.id });
      await createPrimaryAgentAccess({
        checkAdded: async (_req, _res, next) => next(),
        resourceMiddleware: () => async (access, _res, next) => {
          access.resourceAccess = { resourceInfo: agent };
          await next();
        },
        logError: (error) => {
          throw error;
        },
      })(req, res, () => {});
      const readAgent = jest.fn(async () => {
        throw new Error('Unexpected agent reread');
      });
      const loaded = await loadPrimaryAgent(
        { req, agent_id: agent.id, endpoint: 'agents' },
        { getAgent: readAgent },
      );
      expect(loaded).toBe(agent);
      expect(readAgent).not.toHaveBeenCalled();
      await controller(
        req,
        res,
        jest.fn(),
        async () => ({ client }),
        null,
        undefined,
        mode === 'disabled'
          ? undefined
          : {
              limits: { initialMicrousd: 408_900, runMicrousd: 818_900 },
              publicGlobalPricing: (key) => key === 'fixture',
              db: methods,
              transport: {
                noReplay: mode !== 'unsupported-transport',
                noRedirects: true,
                send: mockWire,
              },
              decide: decision,
            },
      );
      expect(res.json.mock.calls[0]?.[0]).toEqual(expect.objectContaining({ status: 'started' }));
      await drained;
    });
    if (mode === 'disabled') {
      expect(calls).toHaveLength(0);
      expect(decision).not.toHaveBeenCalled();
      expect(client.sendCompletion).toHaveBeenCalledTimes(1);
      return;
    }
    expect(jobs.readLiveSteerExecution(conversationId)).toBeUndefined();
    expect(client.sendCompletion).not.toHaveBeenCalled();
    if (mode === 'unsupported-transport') {
      expect(calls).toHaveLength(0);
      expect(decision).not.toHaveBeenCalled();
      expect(publish.mock.calls.some(([, event]) => event?.responseMessage)).toBe(false);
      return;
    }
    expect(decision).toHaveBeenCalledTimes(1);
    const first = { role: 'developer', content: agent.instructions };
    expect(calls.map((call) => call.messages)).toEqual([
      [first, { role: 'user', content: text }],
      ...(mode === 'over-budget' ? [] : [[first, { role: 'user', content: steer }]]),
    ]);
    const completed = writes.filter(
      ({ message }) =>
        message.isCreatedByUser === false && message.unfinished === false && !message.error,
    );
    if (mode === 'lost-claim' || mode === 'over-budget') {
      expect(completed).toHaveLength(0);
      expect(publish.mock.calls.some(([, event]) => event?.responseMessage)).toBe(false);
      return;
    }
    expect(claim).toHaveBeenCalledTimes(1);
    const [streamId, status, , createdAt, options] = claim.mock.calls[0];
    expect([streamId, status, createdAt]).toEqual([conversationId, 'complete', proof.createdAt]);
    expect(options).toMatchObject({
      persistencePending: true,
      expectedProviderExecutionId: proof.executionId,
    });
    expect(completed.map(({ context }) => context)).toEqual([
      expect.stringContaining('saveMessageToDatabase'),
      expect.stringContaining('resumable response end'),
    ]);
    const response = expect.objectContaining({
      messageId: res.json.mock.calls[0][0].responseMessageId,
      parentMessageId: writes[0].message.messageId,
      model: agent.id,
      endpoint: 'agents',
      metadata: { liveSteer: { context: 'fresh_text' } },
      userSubmittedPaths: ['/content/1'],
      content: [
        { type: 'text', text: 'Answer 1' },
        { type: 'steer', steer, steerId: expect.any(String), createdAt: expect.any(Number) },
        { type: 'text', text: 'Answer 2' },
      ],
    });
    expect(completed.map(({ message }) => message)).toEqual([response, response]);
    expect(completed[1].message.content[1].steerId).not.toBe(approvalId);
    const firstResponse = writes.indexOf(completed[0]);
    expect(writes[0].message).toMatchObject({ text, isCreatedByUser: true });
    expect(claim.mock.invocationCallOrder[0]).toBeLessThan(
      db.saveMessage.mock.invocationCallOrder[firstResponse],
    );
    expect(db.saveMessage.mock.invocationCallOrder.at(-1)).toBeLessThan(
      publish.mock.invocationCallOrder[0],
    );
    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish.mock.calls[0][1]).toEqual(
      mode === 'complete'
        ? expect.objectContaining({ final: true, responseMessage: response })
        : null,
    );
  },
);

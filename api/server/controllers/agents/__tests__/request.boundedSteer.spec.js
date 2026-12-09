const express = require('express');
const http = require('supertest');
const passport = require('passport');
const jwt = require('jsonwebtoken');
const { Strategy, ExtractJwt } = require('passport-jwt');
const mongoose = require('mongoose');
const undici = require('undici');
const { EventEmitter, once } = require('node:events');
const { createServer } = require('node:http');
const { createTxMethods, tenantStorage } = require('@librechat/data-schemas');
const {
  GenerationJobManager: jobs,
  createPrimaryAgentAccess,
  createBoundedSteerTransport,
  createBoundedSteerHttp,
  loadPrimaryAgent,
  matchModelName,
  findMatchingPattern,
} = require('@librechat/api');
const db = require('~/models');
const BaseClient = require('~/app/clients/BaseClient');
const controller = require('../request');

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
jest.mock('~/server/middleware', () => ({
  moderateText: (_req, _res, next) => next(),
  requireTermsAcceptance: (_req, _res, next) => next(),
}));
jest.mock('~/server/services/Config', () => ({ getAppConfig: async () => ({}) }));
jest.mock('~/server/services/Endpoints/agents/boundedSteer', () => ({
  review: (...args) => mockBounded.review(...args),
  submit: (...args) => mockBounded.submit(...args),
}));
let mockBounded;
const mountBoundedSteer = require('~/server/routes/agents/boundedSteer');
const requireJwtAuth = require('~/server/middleware/requireJwtAuth');

const pricing = createTxMethods(mongoose, { matchModelName, findMatchingPattern });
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

const readyOrDrain = (ready, drained) =>
  Promise.race([
    ready,
    drained.then(() => {
      throw new Error('Run ended before review');
    }),
  ]);

const modes = [
  'complete',
  'authenticated',
  'authenticated-detach',
  'authenticated-budget',
  'lost-claim',
  'rejected-write',
  'ambiguous-write',
  'over-budget',
  'unsupported-transport',
  'missing-proof',
  'unavailable-proof',
  'proof-timeout',
  'stop-during-proof',
  'disabled',
];

it.each(modes)(
  'owns bounded completion through canonical controller persistence: %s',
  async (mode) => {
    const conversationId = `bounded-${mode}`;
    const authenticated = mode.startsWith('authenticated');
    const overBudget = ['over-budget', 'authenticated-budget'].includes(mode);
    const detached = mode === 'authenticated-detach';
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
    let disconnected = false;
    let closedAtReview;
    let initialSocket;
    let clientClosed = false;
    const server = createServer(async (request, response) => {
      if (calls.length === 0) {
        request.socket.once('close', () => {
          disconnected = true;
        });
      }
      const chunks = [];
      for await (const part of request) chunks.push(part);
      calls.push(JSON.parse(Buffer.concat(chunks).toString()));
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
      // Keep the peer open so the observation measures client retirement, not server teardown.
      response.shouldKeepAlive = true;
      response.writeHead(200, {
        'content-type': 'text/event-stream',
        connection: 'keep-alive',
      });
      response.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
    });
    const dial = undici.buildConnector({});
    const connect = (target, callback) => {
      if (target.hostname !== 'api.openai.com' || target.protocol !== 'https:') {
        return callback(new Error('Unexpected socket target'), null);
      }
      return dial(
        { hostname: '127.0.0.1', protocol: 'http:', port: String(server.address().port) },
        (error, socket) => {
          if (!error && initialSocket == null) {
            initialSocket = socket;
            socket.once('close', () => {
              clientClosed = true;
            });
          }
          callback(error, socket);
        },
      );
    };
    const dispatcher = new undici.Agent({ connections: 1, connect });
    const transport = createBoundedSteerTransport({}, { connect, shared: dispatcher });
    if (mode === 'unsupported-transport') transport.noReplay = false;
    if (mode === 'missing-proof') delete transport.startInitial;
    let stop;
    if (['unavailable-proof', 'proof-timeout', 'stop-during-proof'].includes(mode)) {
      const start = transport.startInitial;
      transport.startInitial = (request) => {
        const initial = start(request);
        return {
          ...initial,
          async retire() {
            await initial.retire();
            if (mode === 'unavailable-proof') return false;
            if (mode === 'stop-during-proof') stop = jobs.abortJob(conversationId);
            return new Promise(() => {});
          },
        };
      };
    }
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
    let ready;
    const reviewReady = new Promise((resolve) => {
      ready = resolve;
    });
    let subscriber;
    let review;
    if (authenticated) {
      req.config.endpoints = {
        agents: {
          boundedSteering: {
            enabled: true,
            decisionMs: 10_000,
            limits: { initialMicrousd: 204_450, runMicrousd: 614_450 },
          },
        },
      };
      req.headers = { 'x-librechat-bounded-steer': 'fresh_text' };
      mockBounded = createBoundedSteerHttp({
        db: methods,
        pricing,
        jobs,
        createTransport: () => transport,
      });
      const auth = 'test-only-jwt-secret';
      passport.use(
        'jwt',
        new Strategy(
          { jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(), secretOrKey: auth },
          (payload, done) => {
            done(null, {
              ...actor,
              id: payload.sub,
              tenantId: payload.tenantId,
              termsAccepted: true,
            });
          },
        ),
      );
      const app = express();
      app.use(express.json(), passport.initialize(), requireJwtAuth);
      mountBoundedSteer(
        app,
        (request, _res, next) => {
          request.config = req.config;
          next();
        },
        [],
      );
      const token = (sub, tenantId = actor.tenantId) => jwt.sign({ sub, tenantId }, auth);
      review = async () => {
        expect(clientClosed).toBe(true);
        expect(calls).toHaveLength(1);
        const path = '/chat/steer/bounded';
        const proof = jobs.readLiveSteerExecution(conversationId);
        const target = { conversationId, generationCreatedAt: proof.createdAt };
        const body = {
          ...target,
          context: 'fresh_text',
          text: steer,
          maxSpendMicrousd: overBudget ? cap + 1 : cap,
        };
        await http(app).post(path).send(body).expect(401);
        await http(app)
          .post(path)
          .auth(token('0123456789abcdef01234568'), { type: 'bearer' })
          .send(body)
          .expect(404);
        await http(app)
          .post(path)
          .auth(token(actor.id, 'other'), { type: 'bearer' })
          .send(body)
          .expect(404);
        await http(app)
          .get(path)
          .query(target)
          .auth(token(actor.id), { type: 'bearer' })
          .expect(200, { context: 'fresh_text', answer: 'Answer 1' });
        await http(app)
          .post(path)
          .auth(token(actor.id), { type: 'bearer' })
          .send({ ...body, generationCreatedAt: proof.createdAt - 1 })
          .expect(404);
        if (detached) subscriber.unsubscribe();
        await http(app)
          .post(path)
          .auth(token(actor.id), { type: 'bearer' })
          .send(body)
          .expect(detached ? 404 : 202);
        await http(app).post(path).auth(token(actor.id), { type: 'bearer' }).send(body).expect(404);
      };
    }
    let proof;
    let approvalId;
    const decision = jest.fn(async ({ approve, context, answer }) => {
      closedAtReview = {
        peer: disconnected,
        client: clientClosed,
        destroyed: initialSocket?.destroyed,
      };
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
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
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
        let host;
        if (authenticated) {
          const selected = mockBounded.select(req);
          host = {
            ...selected,
            async decide(window) {
              proof = window.execution;
              subscriber = await jobs.subscribe(conversationId, () => {});
              const result = selected.decide(window);
              ready();
              return result;
            },
          };
        } else if (mode !== 'disabled') {
          host = {
            limits: { initialMicrousd: 204_450, runMicrousd: 614_450 },
            pricing,
            db: methods,
            transport,
            decisionMs: { 'proof-timeout': 25, 'stop-during-proof': 1_000 }[mode],
            decide: decision,
          };
        }
        await controller(req, res, jest.fn(), async () => ({ client }), null, undefined, host);
        expect(res.json.mock.calls[0]?.[0]).toEqual(expect.objectContaining({ status: 'started' }));
        if (review) {
          await readyOrDrain(reviewReady, drained);
          await review();
        }
        await drained;
        if (stop) await expect(stop).resolves.toMatchObject({ success: true });
      });
      expect(dispatcher.closed).toBe(false);
      expect(dispatcher.destroyed).toBe(false);
    } finally {
      subscriber?.unsubscribe();
      if (review) passport.unuse('jwt');
      await dispatcher.destroy();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    if (mode === 'disabled') {
      expect(calls).toHaveLength(0);
      expect(decision).not.toHaveBeenCalled();
      expect(client.sendCompletion).toHaveBeenCalledTimes(1);
      return;
    }
    expect(jobs.readLiveSteerExecution(conversationId)).toBeUndefined();
    expect(client.sendCompletion).not.toHaveBeenCalled();
    if (
      [
        'unsupported-transport',
        'missing-proof',
        'unavailable-proof',
        'proof-timeout',
        'stop-during-proof',
      ].includes(mode)
    ) {
      expect(calls).toHaveLength(
        mode === 'unsupported-transport' || mode === 'missing-proof' ? 0 : 1,
      );
      expect(decision).not.toHaveBeenCalled();
      expect(
        writes.some(
          ({ message }) =>
            message.isCreatedByUser === false && message.unfinished === false && !message.error,
        ),
      ).toBe(false);
      return;
    }
    expect(decision).toHaveBeenCalledTimes(authenticated ? 0 : 1);
    if (mode === 'complete') {
      // The remote peer can observe FIN later; the local close event is the proof.
      expect(closedAtReview).toMatchObject({ client: true, destroyed: true });
    }
    const first = { role: 'developer', content: agent.instructions };
    expect(calls.map((call) => call.messages)).toEqual([
      [first, { role: 'user', content: text }],
      ...(overBudget || detached ? [] : [[first, { role: 'user', content: steer }]]),
    ]);
    const completed = writes.filter(
      ({ message }) =>
        message.isCreatedByUser === false && message.unfinished === false && !message.error,
    );
    if (mode === 'lost-claim' || overBudget) {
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
    if (detached) {
      expect(completed.at(-1).message.content).toEqual([{ type: 'text', text: 'Answer 1' }]);
      return;
    }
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
      ['complete', 'authenticated'].includes(mode)
        ? expect.objectContaining({ final: true, responseMessage: response })
        : null,
    );
  },
);

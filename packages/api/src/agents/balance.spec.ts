import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import { EventEmitter } from 'events';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { FileSources, agentsEndpointSchema } from 'librechat-data-provider';
import { createMethods, createModels, createResponseStorage } from '@librechat/data-schemas';
import type { IUser, IBalance, AppConfig, StoredResponseRecord } from '@librechat/data-schemas';
import type { AgentRunBalanceDeps } from './balance';
import type { GenerationJob } from '~/types/stream';
import { createRunBalanceCheck } from '~/middleware/runBalance';
import { createAgentRunBalance } from './balance';
import { readChatTurnState } from './chat/state';
import { AgentRunBalanceError } from './errors';
import * as worker from './responses/worker';

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

let mongo: MongoMemoryServer;
let methods: ReturnType<typeof createMethods>;
let Balance: mongoose.Model<IBalance>;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  createModels(mongoose);
  methods = createMethods(mongoose);
  Balance = mongoose.model<IBalance>('Balance');
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

beforeEach(async () => {
  await mongoose.connection.dropDatabase();
  delete process.env.CHECK_BALANCE;
});

const enabled: Pick<AppConfig, 'balance'> = { balance: { enabled: true } };
const disabled: Pick<AppConfig, 'balance'> = { balance: { enabled: false } };
const agent = { model: 'gpt-4o-mini', endpoint: 'openAI', instructions: 'Be brief.' };

function setup(extra?: Partial<AgentRunBalanceDeps>) {
  const logViolation = jest.fn<Promise<void>, Parameters<AgentRunBalanceDeps['logViolation']>>(
    async () => undefined,
  );
  const balance = createAgentRunBalance({
    getMultiplier: methods.getMultiplier,
    reserveBalance: methods.reserveBalance,
    renewBalanceReservation: methods.renewBalanceReservation,
    takeBalanceReservation: methods.takeBalanceReservation,
    releaseBalanceReservation: methods.releaseBalanceReservation,
    logViolation,
    ...extra,
  });
  return { balance, logViolation };
}

async function owner(tokenCredits?: number): Promise<string> {
  const user = new mongoose.Types.ObjectId().toString();
  if (tokenCredits != null) await Balance.create({ user, tokenCredits });
  return user;
}

/** Credits the owner's in-flight runs hold right now. */
async function reserved(user: string): Promise<number> {
  const record = await methods.findBalanceByUser(user, { includeReservedCredits: true });
  return record?.reservedCredits ?? 0;
}

const chat = [{ role: 'user', content: 'Hello there' }];
const responses = [
  'Answer in one line.',
  [{ role: 'user', content: [{ type: 'input_text', text: 'Hi' }] }],
];

describe('createAgentRunBalance against a real balance store', () => {
  it.each([
    ['a chat completion', chat],
    ['a Responses request', responses],
  ])('refuses %s from an empty balance before any reservation', async (_case, prompt) => {
    const { balance, logViolation } = setup();
    const user = await owner(0);

    await expect(
      balance.admit({ req: {}, res: {}, user, appConfig: enabled, agent, prompt }),
    ).rejects.toBeInstanceOf(AgentRunBalanceError);

    expect(await reserved(user)).toBe(0);
    expect(logViolation).toHaveBeenCalledWith(
      {},
      {},
      'token_balance',
      expect.objectContaining({ type: 'token_balance' }),
      0,
    );
  });

  it.each([
    ['a chat completion', chat],
    ['a Responses request', responses],
  ])('holds the cost of %s from a funded balance until released', async (_case, prompt) => {
    const { balance, logViolation } = setup();
    const user = await owner(1_000_000);

    const reservation = await balance.admit({
      req: {},
      res: {},
      user,
      appConfig: enabled,
      agent,
      prompt,
    });

    expect(reservation).toBeDefined();
    expect(await reserved(user)).toBeGreaterThan(0);
    await reservation?.release();
    expect(await reserved(user)).toBe(0);
    expect(logViolation).not.toHaveBeenCalled();
  });

  it('refuses an image-only prompt from an empty balance, whose text estimate is nothing', async () => {
    const { balance } = setup();
    const imageOnly = [
      { role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://x/y.png' } }] },
    ];
    const bare = { model: agent.model, endpoint: agent.endpoint };
    const empty = await owner(0);
    const funded = await owner(1_000_000);

    await expect(
      balance.admit({
        req: {},
        res: {},
        user: empty,
        appConfig: enabled,
        agent: bare,
        prompt: imageOnly,
      }),
    ).rejects.toBeInstanceOf(AgentRunBalanceError);
    const reservation = await balance.admit({
      req: {},
      res: {},
      user: funded,
      appConfig: enabled,
      agent: bare,
      prompt: imageOnly,
    });
    expect(await reserved(funded)).toBeGreaterThan(0);
    await reservation?.release();
  });

  it('prices the prompt, so a balance that covers a short one refuses a long one', async () => {
    const { balance } = setup();
    const user = await owner(1000);
    const long = [{ role: 'user', content: 'lorem ipsum dolor sit amet '.repeat(5000) }];

    const short = await balance.admit({
      req: {},
      res: {},
      user,
      appConfig: enabled,
      agent,
      prompt: chat,
    });
    await short?.release();

    expect(short).toBeDefined();
    await expect(
      balance.admit({ req: {}, res: {}, user, appConfig: enabled, agent, prompt: long }),
    ).rejects.toBeInstanceOf(AgentRunBalanceError);
  });

  it.each([
    ['disabled', disabled],
    ['not configured', undefined],
  ])('changes nothing when balances are %s', async (_case, appConfig) => {
    const { balance, logViolation } = setup();
    const user = await owner(0);

    await expect(
      balance.admit({ req: {}, res: {}, user, appConfig, agent, prompt: chat }),
    ).resolves.toBeUndefined();

    expect(await reserved(user)).toBe(0);
    expect(logViolation).not.toHaveBeenCalled();
  });

  it('holds what a web chat turn counted, at the price of its model, until released', async () => {
    const { balance } = setup();
    const user = await owner(100_000);
    const turn = { model: 'gpt-4o-mini', endpoint: 'openAI', tokens: 1000 };
    const price = methods.getMultiplier({ ...turn, tokenType: 'prompt' });

    const hold = await balance.admitTurn({ req: {}, res: {}, user, appConfig: enabled, ...turn });
    expect(await reserved(user)).toBe(Math.ceil(1000 * price));
    await hold?.release();
    expect(await reserved(user)).toBe(0);
    await expect(
      balance.admitTurn({ req: {}, res: {}, user, appConfig: disabled, ...turn }),
    ).resolves.toBeUndefined();
  });

  it('holds a long prompt at the price of the tier it will be charged at', async () => {
    const { balance } = setup();
    const user = await owner(10_000_000);
    const model = 'vendor/tiered';
    const endpointTokenConfig = {
      [model]: { prompt: 2, completion: 4, context: 1_000_000, 'prompt@272000': 4 },
    };
    const turn = { req: {}, res: {}, user, appConfig: enabled, model, endpointTokenConfig };

    const long = await balance.admitTurn({ ...turn, tokens: 300_000 });
    expect(await reserved(user)).toBe(1_200_000);
    await long?.release();
    const short = await balance.admitTurn({ ...turn, tokens: 272_000 });
    expect(await reserved(user)).toBe(544_000);
    await short?.release();
  });

  it('keeps the amounts of a refused web chat turn, which the chat page shows', async () => {
    const { balance } = setup();
    const user = await owner(10);

    const refused: unknown = await balance
      .admitTurn({ req: {}, res: {}, user, appConfig: enabled, model: 'gpt-4o-mini', tokens: 1000 })
      .catch((error: unknown) => error);

    expect(refused).toBeInstanceOf(Error);
    expect(refused).not.toBeInstanceOf(AgentRunBalanceError);
    expect(JSON.parse(refused instanceof Error ? refused.message : '')).toMatchObject({
      type: 'token_balance',
      balance: 10,
      promptTokens: 1000,
    });
  });
});

const config = (balance: AppConfig['balance']): AppConfig => ({
  config: {},
  fileStrategy: FileSources.local,
  imageOutputType: 'png',
  balance,
});

/** A signed-in user with this much credit. */
async function account(tokenCredits: number, tenantId?: string): Promise<IUser> {
  const email = `${new mongoose.Types.ObjectId().toString()}@example.com`;
  await methods.createUser({ email, tenantId });
  const user: IUser | null = await methods.findUser({ email });
  if (!user) throw new Error('Missing test user');
  // Authentication puts the string id on the request user; a lean read has none.
  user.id = String(user._id);
  await Balance.create({ user: user._id, tokenCredits });
  return user;
}

describe('a remote A2A agent', () => {
  it('runs on an empty balance, and lets its pause be answered on one', async () => {
    const { balance, logViolation } = setup();
    const user = new mongoose.Types.ObjectId().toString();
    const card = 'https://agent.example/card.json';
    const agents = agentsEndpointSchema.parse({ sdkRuntimes: { travel: { a2a: { card } } } });
    const req = {};
    const run = {
      req,
      res: {},
      user,
      prompt: 'Hello',
      appConfig: { ...enabled, endpoints: { agents } } as Pick<AppConfig, 'balance' | 'endpoints'>,
    };
    const sdk_runtime = { id: 'travel', protocolVersion: 1 as const };
    await expect(balance.admit({ ...run, agent })).rejects.toBeInstanceOf(AgentRunBalanceError);
    logViolation.mockClear();
    await expect(balance.admit({ ...run, agent: { ...agent, sdk_runtime } })).resolves.toBe(
      undefined,
    );
    expect(logViolation).not.toHaveBeenCalled();
    expect(readChatTurnState(req).heldCredits).toBe(0);
  });
});

describe('admitBackground', () => {
  async function app(tokenCredits: number, appConfig: AppConfig) {
    const { balance } = setup();
    const user = await account(tokenCredits);
    const queued = jest.fn();
    const server = express();
    server.use(express.json());
    server.post(
      '/responses',
      (req, res, next) =>
        void balance.admitBackground(Object.assign(req, { user, config: appConfig }), res, next),
      (_req, res) => {
        queued();
        res.status(202).json({ status: 'queued' });
      },
    );
    return { server, queued, user: String(user._id) };
  }

  it('answers 429 insufficient_quota for a background response from an empty balance', async () => {
    const { server, queued, user } = await app(0, config({ enabled: true }));

    const refused = await request(server)
      .post('/responses')
      .send({ model: 'agent', input: 'Hi', background: true });

    expect(refused.status).toBe(429);
    expect(refused.body.error).toMatchObject({
      type: 'insufficient_quota',
      code: 'insufficient_quota',
    });
    expect(queued).not.toHaveBeenCalled();
    expect(await reserved(user)).toBe(0);
  });

  it('queues a background response from a funded balance and holds nothing', async () => {
    const { server, queued, user } = await app(100, config({ enabled: true }));

    await request(server)
      .post('/responses')
      .send({ model: 'agent', input: 'Hi', background: true })
      .expect(202);

    expect(queued).toHaveBeenCalledTimes(1);
    expect(await reserved(user)).toBe(0);
  });

  it.each([
    ['a foreground request', { enabled: true }, false],
    ['balances that are off', { enabled: false }, true],
  ])('leaves %s to the run itself', async (_case, balance, background) => {
    const { server, queued } = await app(0, config(balance));

    await request(server)
      .post('/responses')
      .send({ model: 'agent', input: 'Hi', background })
      .expect(202);

    expect(queued).toHaveBeenCalledTimes(1);
  });
});

function tenantOf(job: GenerationJob, tenantId: string): GenerationJob {
  return { ...job, metadata: { ...job.metadata, tenantId } };
}

function expired(job: GenerationJob): GenerationJob {
  const { pendingAction } = job.metadata;
  if (!pendingAction) return job;
  return {
    ...job,
    metadata: { ...job.metadata, pendingAction: { ...pendingAction, expiresAt: Date.now() - 1 } },
  };
}

describe('admitResume', () => {
  const tenantId = 'tenant';
  const decision = {
    conversationId: 'conversation',
    actionId: 'action',
    generationCreatedAt: 1000,
  };

  function paused(owner: string, overrides: Partial<GenerationJob> = {}): GenerationJob {
    return {
      streamId: 'conversation',
      emitter: new EventEmitter(),
      status: 'requires_action',
      createdAt: 1000,
      abortController: new AbortController(),
      readyPromise: Promise.resolve(),
      resolveReady: () => undefined,
      ...overrides,
      metadata: {
        userId: owner,
        tenantId,
        pendingAction: {
          actionId: 'action',
          streamId: 'conversation',
          createdAt: 1000,
          expiresAt: Date.now() + 60_000,
          payload: { type: 'ask_user_question', question: { question: 'Which colour?' } },
        },
        ...overrides.metadata,
      },
    };
  }

  async function app(
    tokenCredits: number,
    balanceConfig: AppConfig['balance'] = { enabled: true },
  ) {
    const { balance, logViolation } = setup();
    const user = await account(tokenCredits, tenantId);
    const id = user.id;
    const getJob = jest.fn(async (): Promise<GenerationJob | undefined> => paused(id));
    const resumed = jest.fn<void | Promise<void>, []>();
    const check = balance.admitResume({
      jobs: { getJob },
      getProtocol: () => 2,
      resume: async (_req, res) => {
        await resumed();
        res.json({ status: 'resuming' });
      },
    });
    const server = express();
    server.use(express.json());
    let seq = 0;
    const pending = new Map<string, Promise<unknown>>();
    server.post('/resume', (req, res, next) => {
      const done = Promise.resolve(
        check(Object.assign(req, { user, config: config(balanceConfig) }), res, next),
      ).catch(next);
      const key = req.get('x-test-request-id');
      if (key) pending.set(key, done);
    });
    // admitResume releases its reservation after resume() settles, which can land after the HTTP response.
    const post = async (body: object, status?: number) => {
      const key = String(++seq);
      try {
        const call = request(server).post('/resume').set('x-test-request-id', key).send(body);
        return status != null ? await call.expect(status) : await call;
      } finally {
        const done = pending.get(key);
        pending.delete(key);
        await done;
      }
    };
    return { id, post, getJob, resumed, logViolation };
  }

  it.each([
    ['an approval', { decisions: [{ tool_call_id: 'call', decision: 'approve' }] }],
    ['a rejection', { decisions: [{ tool_call_id: 'call', decision: 'reject' }] }],
    ['an answer', { answer: 'Blue' }],
  ])('refuses %s from an empty balance, and takes it once there is credit', async (_case, body) => {
    const { id, post, resumed } = await app(0);

    const refused = await post({ ...decision, ...body });

    expect(refused.status).toBe(429);
    expect(refused.body).toEqual({ code: 'token_balance', generationProtocolVersion: 2 });
    expect(refused.headers['x-librechat-generation-protocol']).toBe('2');
    expect(resumed).not.toHaveBeenCalled();

    await Balance.updateOne({ user: id }, { tokenCredits: 100 });
    await post({ ...decision, ...body }, 200);
    expect(resumed).toHaveBeenCalledTimes(1);
    expect(await reserved(id)).toBe(0);
  });

  /** A pause of a turn that held this much. */
  const costing = (id: string, heldCredits: number, actionId = 'action'): GenerationJob => {
    const job = paused(id);
    const { pendingAction } = job.metadata;
    if (pendingAction) Object.assign(pendingAction, { heldCredits, actionId });
    return job;
  };

  it('holds what the paused turn held until the resumed run ends', async () => {
    const { id, post, getJob, resumed } = await app(1000);
    getJob.mockResolvedValue(costing(id, 600));
    let held = 0;
    resumed.mockImplementation(async () => {
      held = await reserved(id);
    });

    await post(decision, 200);

    expect(held).toBe(600);
    expect(await reserved(id)).toBe(0);
  });

  it('refuses a resume that costs more than is left, and takes it after a top-up', async () => {
    const { id, post, getJob, resumed } = await app(500);
    getJob.mockResolvedValue(costing(id, 600));

    const refused = await post(decision);

    expect(refused.status).toBe(429);
    expect(refused.body).toEqual({ code: 'token_balance', generationProtocolVersion: 2 });
    expect(resumed).not.toHaveBeenCalled();
    await Balance.updateOne({ user: id }, { tokenCredits: 600 });
    await post(decision, 200);
    expect(resumed).toHaveBeenCalledTimes(1);
  });

  it('lets one of two resumes through when the balance covers one', async () => {
    const { id, post, getJob, resumed } = await app(1000);
    getJob.mockResolvedValue(costing(id, 600));
    let refuse: () => void = () => undefined;
    const refused = new Promise<void>((resolve) => (refuse = resolve));
    resumed.mockImplementation(() => refused);

    const both = [post(decision), post(decision)].map(async (sent) => {
      const { status } = await sent;
      if (status === 429) refuse();
      return status;
    });

    expect((await Promise.all(both)).sort()).toEqual([200, 429]);
    expect(resumed).toHaveBeenCalledTimes(1);
    expect(await reserved(id)).toBe(0);
  });

  it('frees the hold when the resumed run fails', async () => {
    const { id, post, getJob, resumed } = await app(1000);
    getJob.mockResolvedValue(costing(id, 600));
    resumed.mockRejectedValue(new Error('provider down'));

    await post(decision, 500);

    expect(await reserved(id)).toBe(0);
  });

  it.each<[string, (id: string) => GenerationJob | undefined, object]>([
    ['a missing run', () => undefined, {}],
    ['a run that already goes on', (id) => paused(id, { status: 'running' }), {}],
    ['a run of another user', () => paused('someone-else'), {}],
    ['a run of another tenant', (id) => tenantOf(paused(id), 'other'), {}],
    ['an expired action', (id) => expired(paused(id)), {}],
    ['an action that was replaced', (id) => paused(id), { actionId: 'earlier' }],
    ['a generation that was replaced', (id) => paused(id), { generationCreatedAt: 999 }],
  ])('leaves %s to the resume host', async (_case, job, body) => {
    const { id, post, getJob, resumed, logViolation } = await app(0);
    getJob.mockResolvedValue(job(id));

    await post({ ...decision, ...body }, 200);

    expect(resumed).toHaveBeenCalledTimes(1);
    expect(logViolation).not.toHaveBeenCalled();
  });

  it('reads nothing when balances are off', async () => {
    const { post, getJob, resumed } = await app(0, { enabled: false });

    await post(decision, 200);

    expect(getJob).not.toHaveBeenCalled();
    expect(resumed).toHaveBeenCalledTimes(1);
  });

  it('passes a failed read on instead of resuming', async () => {
    const { post, getJob, resumed } = await app(0);
    getJob.mockRejectedValue(new Error('store down'));

    await post(decision, 500);

    expect(resumed).not.toHaveBeenCalled();
  });
});

describe('a decision on a background response', () => {
  const record = (user: string, heldCredits?: number): StoredResponseRecord => ({
    userId: user,
    responseId: 'resp',
    agentId: 'agent',
    conversationId: 'conversation',
    sourceKeyId: 'key',
    requestKey: 'request',
    requestJSON: '{}',
    fingerprint: '',
    parentMessageId: 'message',
    status: 'in_progress',
    revision: 1,
    createdAt: new Date(),
    updatedAt: new Date(),
    generationCreatedAt: 1000,
    review: {
      actionId: 'action',
      providerExecutionId: 'before',
      expiresAt: Date.now() + 60_000,
      partialResponseJSON: '{}',
      pendingActionJSON: JSON.stringify({ actionId: 'action', heldCredits }),
    },
    resume: {
      intentId: 'intent',
      actionId: 'action',
      state: 'admitted',
      reservedAt: 1000,
      previousProviderExecutionId: 'before',
      providerExecutionId: 'after',
      fingerprint: '',
      decisionJSON: '{}',
      resolutionJSON: '{}',
    },
  });
  const hold = (
    { balance }: ReturnType<typeof setup>,
    user: string,
    intentId = 'intent',
    heldCredits: number | undefined = 600,
  ) =>
    balance.holdDecision({
      req: {},
      res: {},
      user,
      appConfig: enabled,
      record: record(user, heldCredits),
      intentId,
    });

  it('saves one of two decisions when the balance covers one, until it is released', async () => {
    const s = setup();
    const user = await owner(1000);

    const both = await Promise.all([hold(s, user, 'one'), hold(s, user, 'two')]);

    expect(both.map(({ ok }) => ok).sort()).toEqual([false, true]);
    expect(await reserved(user)).toBe(600);
    for (const held of both) if (held.ok) await held.release();
    expect(await reserved(user)).toBe(0);
    expect(await hold(s, user)).toMatchObject({ ok: true });
  });

  it('frees what a decision holds when the response is stopped before its worker came', async () => {
    const s = setup();
    const user = await owner(1000);
    await hold(s, user);

    await s.balance.releaseDecision(record(user, 600));

    expect(await reserved(user)).toBe(0);
  });

  it('passes the hold on to the one worker that resumes the response', async () => {
    const s = setup();
    const user = await owner(1000);
    await hold(s, user);
    jest.spyOn(worker, 'getBackgroundResponseWorkerAdmission').mockReturnValue({
      record: record(user, 600),
      storage: createResponseStorage(mongoose),
      interactive: true,
      resume: {
        intentId: 'intent',
        generationCreatedAt: 1000,
        providerExecutionId: 'after',
        checkpointNamespace: 'namespace',
      },
    });
    const req = Object.assign(Object.create(express.request), { config: config(enabled.balance) });

    const taken = await s.balance.takeDecision(req);

    expect(await reserved(user)).toBe(600);
    // For the pause this run may end in.
    expect(readChatTurnState(req).heldCredits).toBe(600);
    // Delivered twice: the second worker has to ask for itself.
    expect(await s.balance.takeDecision(req)).toBeUndefined();
    // A Stop that comes now leaves the hold to the worker.
    await s.balance.releaseDecision(record(user, 600));
    expect(await reserved(user)).toBe(600);
    await taken?.release();
    expect(await reserved(user)).toBe(0);
  });

  it('holds nothing when balances are off, or when the pause does not say how much', async () => {
    const s = setup();
    const user = await owner(1000);
    const off = { req: {}, res: {}, user, appConfig: disabled, intentId: 'intent' };

    expect(await s.balance.holdDecision({ ...off, record: record(user, 600) })).toMatchObject({
      ok: true,
    });
    expect(
      await s.balance.holdDecision({ ...off, appConfig: enabled, record: record(user) }),
    ).toMatchObject({ ok: true });
    expect(await reserved(user)).toBe(0);
    const empty = await owner(0);
    expect(
      await s.balance.holdDecision({
        ...off,
        user: empty,
        appConfig: enabled,
        record: record(empty),
      }),
    ).toEqual({ ok: false });
  });
});

describe('primary A2A balance bypass across all entry points', () => {
  const card = 'https://agent.example/card.json';
  const a2aAppConfig = {
    ...enabled,
    endpoints: {
      agents: agentsEndpointSchema.parse({ sdkRuntimes: { travel: { a2a: { card } } } }),
    },
  } as unknown as AppConfig;
  const a2aRuntime = { id: 'travel', protocolVersion: 1 as const };
  const entryPoints = [
    'admit',
    'admitBackground',
    'admitResume',
    'holdDecision',
    'schedule',
    'event',
  ] as const;
  type EntryPoint = (typeof entryPoints)[number];

  async function runEntryPoint(
    entry: EntryPoint,
    {
      isA2A,
      tokenCredits,
      heldCredits = 0,
    }: { isA2A: boolean; tokenCredits?: number; heldCredits?: number },
  ): Promise<boolean> {
    const user = await owner(tokenCredits);
    const agentId = 'agent_test';
    const currentAgent: typeof agent & { sdk_runtime?: typeof a2aRuntime } = isA2A
      ? { ...agent, sdk_runtime: a2aRuntime }
      : { ...agent };
    const getAgent = jest.fn(async ({ id }: { id: string }) =>
      id === agentId ? currentAgent : null,
    );
    const { balance } = setup({ getAgent });

    if (entry === 'admit') {
      try {
        await balance.admit({
          req: {},
          res: {},
          user,
          prompt: 'Hello',
          appConfig: a2aAppConfig,
          agent: currentAgent,
        });
        return true;
      } catch (error) {
        if (error instanceof AgentRunBalanceError) return false;
        throw error;
      }
    }

    if (entry === 'admitBackground') {
      const server = express();
      server.use(express.json());
      server.post(
        '/v1/responses',
        (req, res, next) =>
          void balance.admitBackground(
            Object.assign(req, {
              user: { id: user },
              config: a2aAppConfig,
              agent: currentAgent,
            }) as never,
            res,
            next,
          ),
        (_req, res) => {
          res.status(200).json({ ok: true });
        },
      );
      const response = await request(server)
        .post('/v1/responses')
        .send({ model: agentId, background: true });
      return response.status === 200;
    }

    if (entry === 'admitResume') {
      const resumed = jest.fn((_req, res) => res.status(200).json({ ok: true }));
      const job: GenerationJob = {
        streamId: 'convo',
        status: 'requires_action',
        createdAt: 1000,
        metadata: {
          userId: user,
          agent_id: agentId,
          pendingAction: {
            actionId: 'action-1',
            heldCredits,
            expiresAt: Date.now() + 60_000,
          },
        } as GenerationJob['metadata'],
        abortController: new AbortController(),
        readyPromise: Promise.resolve(),
        resolveReady: () => undefined,
        emitter: new EventEmitter(),
      };
      const server = express();
      server.use(express.json());
      server.post('/resume', (req, res, next) => {
        Object.assign(req, { user: { id: user }, config: a2aAppConfig });
        return balance.admitResume({
          jobs: { getJob: async () => job },
          getProtocol: () => 2,
          resume: resumed,
        })(req as never, res, next);
      });
      const response = await request(server)
        .post('/resume')
        .send({ conversationId: 'convo', actionId: 'action-1' });
      return response.status === 200;
    }

    if (entry === 'holdDecision') {
      const held = await balance.holdDecision({
        req: {},
        res: {},
        user,
        appConfig: a2aAppConfig,
        intentId: 'intent-1',
        record: {
          userId: user,
          responseId: 'resp-1',
          agentId,
          conversationId: 'convo',
          sourceKeyId: 'key',
          requestKey: 'request',
          requestJSON: '{}',
          fingerprint: '',
          parentMessageId: 'msg',
          status: 'in_progress',
          revision: 1,
          createdAt: new Date(),
          updatedAt: new Date(),
          generationCreatedAt: 1000,
          review: {
            actionId: 'action-1',
            providerExecutionId: 'before',
            expiresAt: Date.now() + 60_000,
            partialResponseJSON: '{}',
            pendingActionJSON: JSON.stringify({ actionId: 'action-1', heldCredits }),
          },
        },
      });
      if (held.ok) await held.release();
      return held.ok;
    }

    const commonBalanceDeps = {
      getAppConfig: async () => a2aAppConfig,
      findBalance: (userId: string, opts?: { applyReset?: boolean }) =>
        methods.findBalanceByUser(userId, { includeReservedCredits: true, ...opts }),
      getAgent,
    };
    const isOutOfBalance =
      entry === 'schedule'
        ? createRunBalanceCheck({
            ...commonBalanceDeps,
            upsertBalance: (userId, { set, setOnInsert }) =>
              methods.upsertBalanceFields(userId, set ?? {}, setOnInsert ?? {}),
            initializeNullBalance: methods.initializeNullBalance,
          })
        : createRunBalanceCheck(commonBalanceDeps, { readOnly: true });
    const skipped = await isOutOfBalance({ id: user }, agentId);
    return !skipped;
  }

  it.each(entryPoints)('allows a primary A2A agent with no balance record on %s', async (entry) => {
    await expect(runEntryPoint(entry, { isA2A: true })).resolves.toBe(true);
  });

  it.each(entryPoints)(
    'still refuses a local agent with no balance record or zero balance (even with heldCredits 0) on %s',
    async (entry) => {
      await expect(runEntryPoint(entry, { isA2A: false, heldCredits: 0 })).resolves.toBe(false);
      await expect(
        runEntryPoint(entry, { isA2A: false, tokenCredits: 0, heldCredits: 0 }),
      ).resolves.toBe(false);
    },
  );
});

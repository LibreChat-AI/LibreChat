import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import { EventEmitter } from 'events';
import { FileSources } from 'librechat-data-provider';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createMethods, createModels } from '@librechat/data-schemas';
import type { AppConfig, IBalance, IUser } from '@librechat/data-schemas';
import type { AgentRunBalanceDeps } from './balance';
import type { GenerationJob } from '~/types/stream';
import { createAgentRunBalance } from './balance';
import { AgentRunBalanceError } from './errors';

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

function setup() {
  const logViolation = jest.fn<Promise<void>, Parameters<AgentRunBalanceDeps['logViolation']>>(
    async () => undefined,
  );
  const balance = createAgentRunBalance({
    getMultiplier: methods.getMultiplier,
    reserveBalance: methods.reserveBalance,
    renewBalanceReservation: methods.renewBalanceReservation,
    releaseBalanceReservation: methods.releaseBalanceReservation,
    logViolation,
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
    await expect(balance.isExhausted({ req: {}, res: {}, user, appConfig })).resolves.toBe(false);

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

  it('reports an exhausted balance without holding any credit', async () => {
    const { balance } = setup();
    const empty = await owner(0);
    const funded = await owner(10);

    expect(await balance.isExhausted({ req: {}, res: {}, user: empty, appConfig: enabled })).toBe(
      true,
    );
    expect(await balance.isExhausted({ req: {}, res: {}, user: funded, appConfig: enabled })).toBe(
      false,
    );
    expect(await reserved(funded)).toBe(0);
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
    const resumed = jest.fn();
    const check = balance.admitResume({ jobs: { getJob }, getProtocol: () => 2 });
    const server = express();
    server.use(express.json());
    server.post(
      '/resume',
      (req, res, next) =>
        void check(Object.assign(req, { user, config: config(balanceConfig) }), res, next),
      (_req, res) => {
        resumed();
        res.json({ status: 'resuming' });
      },
    );
    const post = (body: object) => request(server).post('/resume').send(body);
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
    await post({ ...decision, ...body }).expect(200);
    expect(resumed).toHaveBeenCalledTimes(1);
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

    await post({ ...decision, ...body }).expect(200);

    expect(resumed).toHaveBeenCalledTimes(1);
    expect(logViolation).not.toHaveBeenCalled();
  });

  it('reads nothing when balances are off', async () => {
    const { post, getJob, resumed } = await app(0, { enabled: false });

    await post(decision).expect(200);

    expect(getJob).not.toHaveBeenCalled();
    expect(resumed).toHaveBeenCalledTimes(1);
  });

  it('passes a failed read on instead of resuming', async () => {
    const { post, getJob, resumed } = await app(0);
    getJob.mockRejectedValue(new Error('store down'));

    await post(decision).expect(500);

    expect(resumed).not.toHaveBeenCalled();
  });
});

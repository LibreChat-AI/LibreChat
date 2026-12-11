import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import { FileSources } from 'librechat-data-provider';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createMethods, createModels } from '@librechat/data-schemas';
import type { AppConfig, IBalance, IUser } from '@librechat/data-schemas';
import type { AgentRunBalanceDeps } from './balance';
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

describe('admitBackground', () => {
  async function app(tokenCredits: number, appConfig: AppConfig) {
    const { balance } = setup();
    const email = `${new mongoose.Types.ObjectId().toString()}@example.com`;
    await methods.createUser({ email });
    const user: IUser | null = await methods.findUser({ email });
    if (!user) throw new Error('Missing test user');
    // Authentication puts the string id on the request user; a lean read has none.
    user.id = String(user._id);
    await Balance.create({ user: user._id, tokenCredits });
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

  const config = (balance: AppConfig['balance']): AppConfig => ({
    config: {},
    fileStrategy: FileSources.local,
    imageOutputType: 'png',
    balance,
  });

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

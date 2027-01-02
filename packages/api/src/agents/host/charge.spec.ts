import express from 'express';
import mongoose from 'mongoose';
import { createServer } from 'node:http';
import { MongoMemoryServer } from 'mongodb-memory-server';
import {
  createModels,
  createMethods,
  tenantStorage,
  logger as appLogger,
} from '@librechat/data-schemas';
import type { AllMethods, BalanceConfig, RemoteCharges } from '@librechat/data-schemas';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import type { GenerationJob } from '~/types/stream';
import type { LostRunDependencies } from '../lost';
import type { RunTicketClaims } from './ticket';
import { createRunCharges, RUN_CHARGE_PATH } from './charge';
import { checkBalance } from '~/middleware/checkBalance';
import { bulkWriteTransactions } from '../transactions';
import { createRunQueueRouter } from './queue';
import { createLostRunHandler } from '../lost';
import { withRunTicket } from './context';
import { mintRunTicket } from './ticket';

const token = 'service-token-'.repeat(4);
const signing = 'web-only-secret';
const settings = {
  tokens: [token],
  host: { url: '', token },
  web: { url: '', token },
  queueTimeoutMs: 2_000,
  tokenTimeoutMs: 1_000,
  ticketGraceMs: 0,
  programPingMs: 15_000,
  programIdleMs: 45_000,
  chargeAwayMs: 20_000,
  chargeFailedMs: 250,
};

let mongo: MongoMemoryServer;
let server: Server;
/** The same database twice: as the web process writes it, and as a run does. */
let web: AllMethods;
let host: AllMethods;
let charges: RemoteCharges;
let balance: BalanceConfig;
let userId: string;
let otherId: string;
/** What the web process answers before its routes see a charge. */
let before: ((charge: { kind: string }) => number | undefined) | undefined;
/** Whether the connection breaks where the answer to a written charge should come. */
let after: ((kind: string) => boolean) | undefined;
const seen: string[] = [];

const app = express();
app.use(express.json(), (req, res, next) => {
  seen.push(req.body.charge?.kind);
  const status = before?.(req.body.charge);
  if (status) return void res.status(status).end();
  const { kind } = req.body.charge ?? {};
  if (after) {
    const answer = res.json.bind(res);
    res.json = (body) => {
      if (!after?.(kind)) return answer(body);
      res.destroy();
      return res;
    };
  }
  next();
});

const listen = (port = 0) =>
  new Promise<void>((resolve) => {
    server = createServer(app).listen(port, '127.0.0.1', resolve);
  });

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  createModels(mongoose);
  web = createMethods(mongoose);
  app.use(
    '/api/agents/host',
    createRunQueueRouter({
      settings: () => settings,
      service: { enqueue: jest.fn(), expediteCompletionWakeups: jest.fn(), fillPlace: jest.fn() },
      signingSecret: () => signing,
      charges: { db: web },
    }),
  );
  await listen();
  settings.web.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  charges = createRunCharges(settings, new AbortController().signal, [100, 200, 400]);
  host = createMethods(mongoose, { getRemoteCharges: () => charges });
}, 60_000);

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  seen.length = 0;
  before = undefined;
  after = undefined;
  balance = { enabled: true, startBalance: 1_000 };
  const [user, other] = await mongoose.models.User.create([
    { email: `${new mongoose.Types.ObjectId()}@example.com`, provider: 'local' },
    { email: `${new mongoose.Types.ObjectId()}@example.com`, provider: 'local' },
  ]);
  userId = String(user._id);
  otherId = String(other._id);
});

const asRun = <T>(work: () => Promise<T>, claims: Partial<RunTicketClaims> = {}): Promise<T> => {
  const { ticket } = mintRunTicket({ runId: 'run-1', userId, balance, ...claims }, signing);
  return withRunTicket(ticket, work);
};
const credits = async (user = userId) => (await web.findBalanceByUser(user))?.tokenCredits;
const ledger = (user = userId) => web.getTransactions({ user });
const post = (body: object) =>
  fetch(new URL(RUN_CHARGE_PATH, settings.web.url), {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });

const spend = (methods: AllMethods, user: string) =>
  methods.spendStructuredTokens(
    {
      user,
      conversationId: 'c-1',
      model: 'gpt-4o',
      context: 'message',
      balance: { enabled: true },
    },
    { promptTokens: { input: 10, write: 4, read: 6 }, completionTokens: 5 },
  );

describe('what a run spends', () => {
  it('is recorded and debited as in one process', async () => {
    for (const user of [userId, otherId]) {
      await web.upsertBalanceFields(user, { tokenCredits: 5_000 });
    }
    await asRun(() => spend(host, userId));
    await spend(web, otherId);

    const plain = (rows: Awaited<ReturnType<typeof ledger>>) =>
      rows.map(({ tokenType, rawAmount, tokenValue, rate, model, context, inputTokens }) => ({
        ...{ tokenType, rawAmount, tokenValue, rate, model, context, inputTokens },
      }));
    const rows = plain(await ledger());
    expect(rows).toHaveLength(2);
    expect(rows).toEqual(plain(await ledger(otherId)));
    expect(await credits()).toBeLessThan(5_000);
    expect(await credits()).toBe(await credits(otherId));
    expect(seen).toEqual(['record', 'debit', 'record', 'debit']);
  });

  it('is written in one step for a whole run, with its key and totals', async () => {
    await web.upsertBalanceFields(userId, { tokenCredits: 100 });
    const keySpend = { inputTokens: 0, outputTokens: 0 };
    const doc = { user: userId, conversationId: 'c-1', context: 'message' };
    await tenantStorage.run({ keyId: 'key-1', keySpend }, () =>
      asRun(() =>
        bulkWriteTransactions(
          {
            user: userId,
            docs: [
              {
                doc: { ...doc, tokenType: 'prompt', rawAmount: -20, tokenValue: -30 },
                tokenValue: -30,
                balance: { enabled: true },
              },
              {
                doc: { ...doc, tokenType: 'completion', rawAmount: -5, tokenValue: -10 },
                tokenValue: -10,
                balance: { enabled: true },
              },
            ],
          },
          { insertMany: host.bulkInsertTransactions, updateBalance: host.updateBalance },
        ),
      ),
    );
    expect(await credits()).toBe(60);
    expect((await ledger()).map(({ keyId }) => keyId)).toEqual(['key-1', 'key-1']);
    expect(keySpend).toEqual({ inputTokens: 20, outputTokens: 5 });
    expect(seen).toEqual(['record', 'debit']);
  });

  it('retains the saved executor through the run host without changing the owner', async () => {
    await asRun(() =>
      host.bulkInsertTransactions([
        {
          user: userId,
          tokenType: 'prompt',
          rawAmount: -4,
          tokenValue: -4,
          agentId: 'agent_worker',
        },
      ]),
    );
    expect(await ledger()).toMatchObject([{ agentId: 'agent_worker', rawAmount: -4 }]);
  });

  it('is booked on the key that its ticket was signed in with', async () => {
    const doc = { user: userId, conversationId: 'c-1', context: 'message' };
    const record = () =>
      tenantStorage.run({ keyId: 'another-key' }, () =>
        host.bulkInsertTransactions([
          { ...doc, tokenType: 'prompt', rawAmount: -1, tokenValue: -1 },
        ]),
      );
    await asRun(record, { signIn: { kind: 'key', keyId: 'key-1' } });
    expect((await ledger()).map(({ keyId }) => keyId)).toEqual(['key-1']);
  });

  it('starts a missing balance as its ticket says', async () => {
    await asRun(() =>
      host.updateBalance({
        user: userId,
        incrementValue: -100,
        balanceConfig: { enabled: true, startBalance: 999_999 },
      }),
    );
    expect(await credits()).toBe(900);
  });
});

describe('a reservation', () => {
  const check = (amount: number, balanceConfig: BalanceConfig = balance) =>
    checkBalance(
      { req: {}, res: {}, txData: { user: userId, amount } },
      {
        getMultiplier: () => 1,
        logViolation: jest.fn(),
        balanceConfig,
        reserveBalance: host.reserveBalance,
        renewBalanceReservation: host.renewBalanceReservation,
        releaseBalanceReservation: host.releaseBalanceReservation,
      },
    );
  const held = async () =>
    (await web.findBalanceByUser(userId, { includeReservedCredits: true }))?.reservedCredits;

  it('gives up what the run is charged, in the same request', async () => {
    await web.upsertBalanceFields(userId, { tokenCredits: 5_000 });
    await asRun(async () => {
      const reservation = await check(400);
      seen.length = 0;
      const cost = { user: userId, holdId: reservation.hold.id };
      expect(await host.updateBalance({ ...cost, incrementValue: -150 })).toMatchObject({
        held: 250,
      });
      expect(await held()).toBe(250);
      expect(await host.updateBalance({ ...cost, incrementValue: -350 })).toMatchObject({
        held: 0,
      });
      expect(await held()).toBe(0);
      expect(seen).toEqual(['debit', 'debit']);
      await reservation.release();
    });
    expect(await credits()).toBe(4_500);
    expect(await held()).toBe(0);
  });

  it('is released in one write after the run was charged', async () => {
    await web.upsertBalanceFields(userId, { tokenCredits: 5_000 });
    const { Balance } = mongoose.models;
    await asRun(async () => {
      const { hold, release } = await check(400);
      await bulkWriteTransactions(
        {
          user: userId,
          docs: [{ doc: { user: userId, tokenType: 'prompt' }, tokenValue: -149.5, balance }],
          hold,
        },
        { insertMany: host.bulkInsertTransactions, updateBalance: host.updateBalance },
      );
      expect(hold.amount).toBe(250);
      expect(await held()).toBe(250);
      const reads = jest.spyOn(Balance, 'findOne');
      const writes = jest.spyOn(Balance, 'bulkWrite');
      await release();
      expect(reads).not.toHaveBeenCalled();
      expect(writes).toHaveBeenCalledTimes(1);
      reads.mockRestore();
      writes.mockRestore();
    });
    expect(await held()).toBe(0);
    expect(await credits()).toBe(4_850.5);
  });

  it('is released in full when nobody said that a charge lowered it', async () => {
    await web.upsertBalanceFields(userId, { tokenCredits: 5_000 });
    await asRun(async () => {
      const { hold, release } = await check(400);
      /* As a web process does that does not know the hold of a charge. */
      const updateBalance = ({
        holdId: _holdId,
        ...charge
      }: Parameters<typeof host.updateBalance>[0]) => host.updateBalance(charge);
      await bulkWriteTransactions(
        {
          user: userId,
          docs: [{ doc: { user: userId, tokenType: 'prompt' }, tokenValue: -900, balance }],
          hold,
        },
        { insertMany: host.bulkInsertTransactions, updateBalance },
      );
      expect(await held()).toBe(400);
      await release();
    });
    expect(await held()).toBe(0);
    expect(await credits()).toBe(4_100);
  });

  it('is gone once it is spent, and needs no release', async () => {
    await web.upsertBalanceFields(userId, { tokenCredits: 5_000 });
    await asRun(async () => {
      const { hold, release } = await check(400);
      await bulkWriteTransactions(
        {
          user: userId,
          docs: [{ doc: { user: userId, tokenType: 'prompt' }, tokenValue: -900, balance }],
          hold,
        },
        { insertMany: host.bulkInsertTransactions, updateBalance: host.updateBalance },
      );
      const record = await mongoose.models.Balance.findOne({ user: userId }).select(
        '+reservations',
      );
      expect(record.reservations).toHaveLength(0);
      seen.length = 0;
      await release();
      expect(seen).toEqual([]);
    });
    expect(await held()).toBe(0);
    expect(await credits()).toBe(4_100);
  });

  it('releases a lost decision once when cleanup overlaps', async () => {
    const { ticketId } = mintRunTicket({ userId, runId: 'response', queued: true }, signing);
    const hold = { user: userId, amount: 40, reservationId: 'decision' };
    await web.upsertBalanceFields(userId, { tokenCredits: 100 });
    const expiresAt = new Date(Date.now() + 60_000);
    await web.reserveBalance({ ...hold, expiresAt });
    await web.reserveBalance({ ...hold, reservationId: 'other', expiresAt });
    const deps: Pick<LostRunDependencies, 'failResponse'> = {
      failResponse: () => host.releaseBalanceReservation(hold),
    };
    const lose = createLostRunHandler(deps as LostRunDependencies);
    const job = {
      streamId: 'response',
      metadata: { userId, terminalPersistenceOwner: 'external', runTicketId: ticketId },
    } as GenerationJob;
    await Promise.all([lose(job), lose(job)]);
    expect(await held()).toBe(40);
    expect(await credits()).toBe(100);
    await expect(
      withRunTicket(ticketId, () => host.reserveBalance({ ...hold, expiresAt })),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('is released only by who knows what it held, and never adds credits', async () => {
    const hold = { user: userId, reservationId: 'r-1' };
    await web.upsertBalanceFields(userId, { tokenCredits: 5_000 });
    await asRun(async () => {
      await host.reserveBalance({ ...hold, amount: 40, expiresAt: new Date(Date.now() + 60_000) });
      await host.releaseBalanceReservation({ ...hold, amount: 39 });
      expect(await held()).toBe(40);
      await host.releaseBalanceReservation({ ...hold, amount: 1_000_000 });
      await host.releaseBalanceReservation({ ...hold, amount: 40 });
    });
    expect(await held()).toBe(0);
    expect(await credits()).toBe(5_000);
  });

  it('holds credits until it is released', async () => {
    await asRun(async () => {
      const reservation = await check(400);
      expect(await held()).toBe(400);
      await expect(check(700)).rejects.toThrow('token_balance');
      await reservation.release();
    });
    expect(await held()).toBe(0);
  });

  it('applies a refill that is due when a balance is only read', async () => {
    balance = {
      enabled: true,
      startBalance: 1_000,
      autoRefillEnabled: true,
      refillMode: 'reset',
      refillAmount: 700,
      refillIntervalValue: 1,
      refillIntervalUnit: 'hours',
    };
    const lastRefill = new Date(Date.now() - 2 * 60 * 60 * 1000);
    const { enabled: _enabled, startBalance: _start, ...policy } = balance;
    await mongoose.models.Balance.create({ ...policy, user: userId, tokenCredits: 5, lastRefill });
    await asRun(async () => {
      expect((await host.findBalanceByUser(userId))?.tokenCredits).toBe(700);
    });
    expect(seen).toEqual(['reserve']);
  });

  it('is renewed, and taken over once', async () => {
    await asRun(async () => {
      const expiresAt = new Date(Date.now() + 60_000);
      const hold = { user: userId, reservationId: 'r-1' };
      await host.reserveBalance({ ...hold, amount: 10, expiresAt });
      const later = new Date(Date.now() + 120_000);
      await host.renewBalanceReservation({ ...hold, expiresAt: later });
      const row = await mongoose.models.Balance.findOne({ user: userId }).select('+reservations');
      expect(row.reservations[0].expiresAt).toEqual(later);
      const take = { ...hold, nextId: 'r-2', expiresAt: later };
      expect(await host.takeBalanceReservation(take)).toBe(true);
      expect(await host.takeBalanceReservation({ ...take, nextId: 'r-3' })).toBe(false);
    });
  });

  it('takes start balance and refills from the ticket, not from the run', async () => {
    const generous = { ...balance, startBalance: 1_000_000, autoRefillEnabled: true };
    await asRun(() =>
      expect(check(2_000, { ...generous, refillAmount: 1_000_000 })).rejects.toThrow(
        'token_balance',
      ),
    );
    expect(await credits()).toBe(1_000);
  });
});

describe('a charge that is refused', () => {
  const debit = { kind: 'debit', debitId: 'd-1', credits: 5 };
  const row = { _id: '0123456789abcdef01234567', tokenType: 'prompt' };
  const ticketOf = (claims: Partial<RunTicketClaims> = {}, secret = signing) =>
    mintRunTicket({ runId: 'run-1', userId, ...claims }, secret).ticket;

  it('names another user than the ticket', async () => {
    const response = await post({ ticket: ticketOf(), user: otherId, charge: debit });
    expect(response.status).toBe(403);
    expect(await credits(otherId)).toBeUndefined();
  });

  it('has a ticket that this process did not sign', async () => {
    const ticket = ticketOf({}, 'another-secret');
    expect((await post({ ticket, user: userId, charge: debit })).status).toBe(403);
  });

  it.each([
    ['a debit that adds credits', { kind: 'debit', debitId: 'd-1', credits: -5 }],
    [
      'credits in the ledger',
      { kind: 'record', docs: [{ ...row, tokenType: 'credits', rawAmount: -5 }] },
    ],
    ['an amount that adds', { kind: 'record', docs: [{ ...row, rawAmount: 5 }] }],
    ['a value that adds', { kind: 'record', docs: [{ ...row, tokenValue: 5 }] }],
    ['a negative hold', { kind: 'reserve', reservationId: 'r', amount: -5, expiresAt: new Date() }],
    ['a negative release', { kind: 'release', reservationId: 'r', amount: -5 }],
  ])('is %s', async (_name, charge) => {
    const response = await post({ ticket: ticketOf(), user: userId, charge });
    expect(response.status).toBe(400);
    expect(await credits()).toBeUndefined();
    expect(await ledger()).toEqual([]);
  });

  it('does not come from a run', async () => {
    await expect(host.updateBalance({ user: userId, incrementValue: -5 })).rejects.toThrow(
      'Only a run can be charged',
    );
  });
});

describe('while the web process is away', () => {
  const restart = async (downMs: number) => {
    const { port } = server.address() as AddressInfo;
    await new Promise((resolve) => server.close(resolve));
    setTimeout(() => void listen(port), downMs);
  };

  it('is written once it is back', async () => {
    await web.upsertBalanceFields(userId, { tokenCredits: 100 });
    await restart(150);
    await asRun(() => host.updateBalance({ user: userId, incrementValue: -30 }));
    expect(await credits()).toBe(70);
    expect(seen).toEqual(['debit']);
  });

  it('is sent again after an answer that something else gave', async () => {
    let refused = 0;
    before = () => (refused++ < 2 ? 503 : undefined);
    await web.upsertBalanceFields(userId, { tokenCredits: 100 });
    await asRun(() => host.updateBalance({ user: userId, incrementValue: -30 }));
    expect(await credits()).toBe(70);
    expect(seen).toHaveLength(3);
  });

  it('is written once when its answers are lost', async () => {
    const lost = new Map<string, number>();
    /** Written, and then the answer never arrives. */
    after = (kind) => {
      const times = lost.get(kind) ?? 0;
      lost.set(kind, times + 1);
      return times < 2;
    };
    await web.upsertBalanceFields(userId, { tokenCredits: 5_000 });
    const hold = { user: userId, reservationId: 'r-1' };
    const expiresAt = new Date(Date.now() + 60_000);
    await asRun(async () => {
      await expect(host.reserveBalance({ ...hold, amount: 40, expiresAt })).resolves.toEqual({
        reserved: true,
        balance: 5_000,
      });
      await expect(
        host.takeBalanceReservation({ ...hold, nextId: 'r-2', expiresAt }),
      ).resolves.toBe(true);
      const doc = { user: userId, conversationId: 'c-1', tokenType: 'prompt' as const };
      await host.bulkInsertTransactions([
        { ...doc, rawAmount: -1 },
        { ...doc, rawAmount: -2 },
      ]);
      const { tokenCredits } = await host.updateBalance({ user: userId, incrementValue: -30 });
      expect(tokenCredits).toBe(4_970);
      await host.releaseBalanceReservation({ ...hold, reservationId: 'r-2', amount: 40 });
    });
    expect(await credits()).toBe(4_970);
    expect((await ledger()).map(({ rawAmount }) => rawAmount).sort()).toEqual([-1, -2]);
    const record = await web.findBalanceByUser(userId, { includeReservedCredits: true });
    expect(record?.reservedCredits).toBe(0);
    expect(Object.fromEntries(lost)).toEqual({
      reserve: 3,
      take: 3,
      record: 3,
      debit: 3,
      release: 3,
    });
  });

  /** When the last try of a run process can arrive, at worst: every one before it ran out. */
  it.each([
    ['of an earlier release', 2_000, 7 * 2_000 + 30_750],
    ['of an earlier release that waits long', 60_000, 7 * 60_000 + 30_750],
    ['of an earlier release that waits longest', 300_000, 7 * 300_000 + 30_750],
    ['with the longest retries there are', 2_000, 300_000 + 2_000],
  ])('is written once when a run process %s sends it again', async (_, timeoutMs, lastTryMs) => {
    const other = `/timeout-${timeoutMs}`;
    app.use(
      other,
      createRunQueueRouter({
        settings: () => ({ ...settings, queueTimeoutMs: timeoutMs }),
        service: { enqueue: jest.fn(), expediteCompletionWakeups: jest.fn(), fillPlace: jest.fn() },
        signingSecret: () => signing,
        charges: { db: web },
      }),
    );
    const debit = async (debitId: string) => {
      const { ticket } = mintRunTicket({ runId: 'run-1', userId, balance }, signing);
      const response = await fetch(`${settings.web.url}${other}/charge`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({
          ticket,
          user: userId,
          charge: { kind: 'debit', debitId, credits: 30 },
        }),
      });
      expect(response.status).toBe(200);
    };
    await web.upsertBalanceFields(userId, { tokenCredits: 100 });
    await debit('first');
    const sent = Date.now();
    const clock = jest.spyOn(Date, 'now').mockImplementation(() => sent + lastTryMs);
    try {
      /** Another debit forgets the ones that have expired. */
      await debit('second');
      await debit('first');
    } finally {
      clock.mockRestore();
    }
    expect(await credits()).toBe(40);
  });

  describe('for as long as a restart takes', () => {
    let exit: AbortController;
    const patient = createMethods(mongoose, {
      getRemoteCharges: () =>
        createRunCharges(
          { ...settings, chargeAwayMs: 180_000, chargeFailedMs: 30_000 },
          exit.signal,
        ),
    });
    let error: jest.SpyInstance;
    let web: jest.SpyInstance;
    /** Tries until the web process answers, in ms from the first one. */
    const chargeWhile = async (
      away: (signal?: AbortSignal | null) => Promise<globalThis.Response>,
      forMs: number,
    ) => {
      const started = Date.now();
      web.mockImplementation(async (_url, init) =>
        Date.now() - started < forMs ? away(init?.signal) : globalThis.Response.json({ left: 70 }),
      );
      const outcome = asRun(() =>
        patient.updateBalance({ user: userId, incrementValue: -30 }),
      ).then(
        ({ tokenCredits }) => ({ tokenCredits, after: Date.now() - started }),
        () => ({ tokenCredits: undefined, after: Date.now() - started }),
      );
      await jest.advanceTimersByTimeAsync(400_000);
      return outcome;
    };

    beforeEach(() => {
      exit = new AbortController();
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
      error = jest.spyOn(appLogger, 'error').mockImplementation();
      web = jest.spyOn(globalThis, 'fetch');
    });

    afterEach(() => {
      jest.useRealTimers();
      error.mockRestore();
      web.mockRestore();
    });

    it('is written within seconds of a web process that was away for two minutes', async () => {
      const { tokenCredits, after } = await chargeWhile(
        () => Promise.reject(new TypeError('fetch failed')),
        120_000,
      );
      expect(tokenCredits).toBe(70);
      expect(after).toBeLessThanOrEqual(125_000);
      expect(error).not.toHaveBeenCalled();
    });

    it('is given up after half a minute of answers that it was not written', async () => {
      const { tokenCredits, after } = await chargeWhile(
        async () => new globalThis.Response(null, { status: 500 }),
        120_000,
      );
      expect(tokenCredits).toBeUndefined();
      expect(after).toBeLessThanOrEqual(30_000);
      expect(error).toHaveBeenCalledWith(
        '[agent host] A charge was not confirmed',
        expect.objectContaining({ status: 500 }),
      );
    });

    it('is tried once when it begins shortly before the exit', async () => {
      exit.abort();
      const written = await chargeWhile(() => Promise.reject(new TypeError('fetch failed')), 0);
      expect(written).toEqual({ tokenCredits: 70, after: 0 });
      const lost = await chargeWhile(() => Promise.reject(new TypeError('fetch failed')), 300_000);
      expect(lost).toEqual({ tokenCredits: undefined, after: 0 });
      expect(web).toHaveBeenCalledTimes(2);
      expect(error).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['refuses every try', () => Promise.reject(new TypeError('fetch failed'))],
      [
        'leaves a try without an answer',
        (signal?: AbortSignal | null) =>
          new Promise<globalThis.Response>((_resolve, reject) =>
            signal?.addEventListener('abort', () => reject(signal.reason)),
          ),
      ],
    ])('is logged before the run process has to exit when the web process %s', async (_, away) => {
      setTimeout(() => exit.abort(), 55_000);
      const { after } = await chargeWhile(away, 300_000);
      expect(after).toBe(55_000);
      expect(error).toHaveBeenCalledWith(
        '[agent host] A charge was not confirmed',
        expect.objectContaining({ charge: expect.objectContaining({ kind: 'debit' }) }),
      );
    });
  });

  it('is logged with its amounts after the last try', async () => {
    const error = jest.spyOn(appLogger, 'error').mockImplementation();
    before = () => 500;
    await expect(
      asRun(() => host.updateBalance({ user: userId, incrementValue: -30 })),
    ).rejects.toMatchObject({ status: 500 });
    expect(seen.length).toBeGreaterThan(1);
    expect(error).toHaveBeenCalledWith(
      '[agent host] A charge was not confirmed',
      expect.objectContaining({
        user: userId,
        charge: expect.objectContaining({ kind: 'debit', credits: 30 }),
      }),
    );
    error.mockRestore();
  });

  it('is not sent again when it was refused', async () => {
    const error = jest.spyOn(appLogger, 'error').mockImplementation();
    before = () => 403;
    await expect(
      asRun(() => host.updateBalance({ user: userId, incrementValue: -30 })),
    ).rejects.toMatchObject({ status: 403 });
    expect(seen).toEqual(['debit']);
    error.mockRestore();
  });
});

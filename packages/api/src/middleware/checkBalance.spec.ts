import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { logger, tokenValues, createModels, createMethods } from '@librechat/data-schemas';
import {
  Providers,
  EModelEndpoint,
  ViolationTypes,
  MIN_BALANCE_RESERVATION_TTL_MS,
  DEFAULT_BALANCE_RESERVATION_TTL_MS,
} from 'librechat-data-provider';
import type { BalanceConfig, IBalance } from '@librechat/data-schemas';
import type { Response } from 'express';
import type { BalanceReservation, CheckBalanceDeps } from './checkBalance';
import type { EndpointTokenConfig } from '~/types/tokens';
import type { ServerRequest } from '~/types/http';
import {
  checkBalance,
  createBalanceReservations,
  withBalanceReservations,
  takeOverBalance,
} from './checkBalance';
import { toBillingTokenConfig, toFreeTokenConfig } from '~/endpoints/custom/initialize';
import { prepareStructuredTokenSpend, prepareTokenSpend } from '~/agents/transactions';
import { findMatchingPattern, matchModelName, processModelData } from '~/utils';
import { getGoogleTokenConfig } from '~/endpoints/google/pricing';
import { createAgentRunBalance } from '~/agents/balance';
import { AgentRunBalanceError } from '~/agents/errors';

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: {
    debug: jest.fn(),
    error: jest.fn(),
    warn: jest.fn(),
  },
}));

describe('checkBalance', () => {
  const createMockDeps = (overrides: Partial<CheckBalanceDeps> = {}): CheckBalanceDeps => ({
    reserveBalance: jest.fn().mockResolvedValue({ reserved: true, balance: 1000 }),
    renewBalanceReservation: jest.fn().mockResolvedValue(undefined),
    releaseBalanceReservation: jest.fn().mockResolvedValue(undefined),
    getMultiplier: jest.fn().mockReturnValue(1),
    logViolation: jest.fn().mockResolvedValue(undefined),
    ...overrides,
  });

  const req = { user: { id: 'user-1' } } as ServerRequest;
  const res = {} as Response;

  const baseTxData = {
    user: 'user-1',
    tokenType: 'prompt',
    amount: 100,
    endpoint: 'openAI',
    model: 'gpt-4',
  };

  const reserveRequest = (deps: CheckBalanceDeps) =>
    (deps.reserveBalance as jest.Mock).mock.calls[0][0];

  it('reserves the token cost and releases that reservation exactly once', async () => {
    const deps = createMockDeps({ getMultiplier: jest.fn().mockReturnValue(2) });

    const reservation = await checkBalance({ req, res, txData: baseTxData }, deps);

    expect(deps.reserveBalance).toHaveBeenCalledWith({
      user: 'user-1',
      amount: 200,
      reservationId: expect.any(String),
      expiresAt: expect.any(Date),
      initialBalance: undefined,
    });
    const { reservationId } = reserveRequest(deps);
    expect(deps.releaseBalanceReservation).not.toHaveBeenCalled();

    await Promise.all([reservation.release(), reservation.release()]);
    await reservation.release();

    expect(deps.releaseBalanceReservation).toHaveBeenCalledTimes(1);
    expect(deps.releaseBalanceReservation).toHaveBeenCalledWith({
      user: 'user-1',
      reservationId,
      amount: 200,
    });
  });

  it('logs instead of throwing when a release fails', async () => {
    const deps = createMockDeps({
      releaseBalanceReservation: jest.fn().mockRejectedValue(new Error('DB unavailable')),
    });

    const reservation = await checkBalance({ req, res, txData: baseTxData }, deps);

    await expect(reservation.release()).resolves.toBeUndefined();
    expect(logger.error).toHaveBeenCalledWith(
      '[Balance.check] Failed to release balance reservation',
      expect.objectContaining({ user: 'user-1' }),
    );
  });

  it('throws a TOKEN_BALANCE violation with the unreserved balance when refused', async () => {
    const deps = createMockDeps({
      reserveBalance: jest.fn().mockResolvedValue({ reserved: false, balance: 10 }),
    });

    await expect(
      checkBalance({ req, res, txData: { ...baseTxData, amount: 100 } }, deps),
    ).rejects.toThrow();

    expect(deps.logViolation).toHaveBeenCalledWith(
      req,
      res,
      ViolationTypes.TOKEN_BALANCE,
      expect.objectContaining({ balance: 10, tokenCost: 100 }),
      0,
    );
  });

  it('reports no less than zero balance when reservations exceed the credits', async () => {
    const deps = createMockDeps({
      reserveBalance: jest.fn().mockResolvedValue({ reserved: false, balance: -200 }),
    });

    await expect(checkBalance({ req, res, txData: baseTxData }, deps)).rejects.toThrow();

    expect(deps.logViolation).toHaveBeenCalledWith(
      req,
      res,
      ViolationTypes.TOKEN_BALANCE,
      expect.objectContaining({ balance: 0, tokenCost: 100 }),
      0,
    );
  });

  it('propagates a failure of the balance store instead of reporting a balance violation', async () => {
    const deps = createMockDeps({
      reserveBalance: jest.fn().mockRejectedValue(new Error('DB unavailable')),
    });

    await expect(checkBalance({ req, res, txData: baseTxData }, deps)).rejects.toThrow(
      'DB unavailable',
    );
    expect(deps.logViolation).not.toHaveBeenCalled();
  });

  describe('reservation expiry', () => {
    const expiryOf = (deps: CheckBalanceDeps) => reserveRequest(deps).expiresAt.getTime();

    it('expires reservations after the configured TTL', async () => {
      const deps = createMockDeps({ balanceConfig: { reservationTtlMs: 20_000 } });
      const before = Date.now();

      await checkBalance({ req, res, txData: baseTxData }, deps);

      expect(expiryOf(deps)).toBeGreaterThanOrEqual(before + 20_000);
      expect(expiryOf(deps)).toBeLessThanOrEqual(Date.now() + 20_000);
    });

    it('falls back to the default TTL, warning once, when the configured TTL is invalid', async () => {
      const balanceConfig = { reservationTtlMs: -1 } as BalanceConfig;
      const before = Date.now();

      for (let i = 0; i < 2; i++) {
        const deps = createMockDeps({ balanceConfig });
        await checkBalance({ req, res, txData: baseTxData }, deps);
        expect(expiryOf(deps)).toBeGreaterThanOrEqual(before + DEFAULT_BALANCE_RESERVATION_TTL_MS);
      }

      expect(logger.warn).toHaveBeenCalledTimes(1);
    });
  });

  describe('reservation renewal', () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it('renews a held reservation every half TTL until it is released', async () => {
      const deps = createMockDeps({ balanceConfig: { reservationTtlMs: 10_000 } });

      const reservation = await checkBalance({ req, res, txData: baseTxData }, deps);
      const { reservationId } = reserveRequest(deps);

      await jest.advanceTimersByTimeAsync(5_000);
      expect(deps.renewBalanceReservation).toHaveBeenCalledTimes(1);
      expect(deps.renewBalanceReservation).toHaveBeenCalledWith({
        user: 'user-1',
        reservationId,
        expiresAt: new Date(Date.now() + 10_000),
      });
      await jest.advanceTimersByTimeAsync(5_000);
      expect(deps.renewBalanceReservation).toHaveBeenCalledTimes(2);

      await reservation.release();
      await jest.advanceTimersByTimeAsync(50_000);
      expect(deps.renewBalanceReservation).toHaveBeenCalledTimes(2);
    });

    it('leaves a reservation for another process unrenewed, and renews it there', async () => {
      const deps = createMockDeps({ balanceConfig: { reservationTtlMs: 10_000 } });
      const held = await checkBalance({ req, res, txData: baseTxData, handoverId: 'intent' }, deps);
      expect(reserveRequest(deps).reservationId).toBe('intent');
      await jest.advanceTimersByTimeAsync(9_000);
      expect(deps.renewBalanceReservation).not.toHaveBeenCalled();

      const takeBalanceReservation = jest.fn().mockResolvedValue(true);
      const { credits } = held;
      const taken = await takeOverBalance(
        { user: 'user-1', handoverId: 'intent', credits },
        { ...deps, takeBalanceReservation },
      );
      const { nextId } = takeBalanceReservation.mock.calls[0][0];
      expect(takeBalanceReservation).toHaveBeenCalledWith({
        user: 'user-1',
        reservationId: 'intent',
        nextId,
        expiresAt: new Date(Date.now() + 10_000),
      });
      await jest.advanceTimersByTimeAsync(5_000);
      expect(deps.renewBalanceReservation).toHaveBeenCalledWith(
        expect.objectContaining({ reservationId: nextId }),
      );
      await taken?.release();
      expect(deps.releaseBalanceReservation).toHaveBeenCalledWith({
        user: 'user-1',
        reservationId: nextId,
        amount: credits,
      });
    });

    it('retries a failed renewal well before the reservation would expire', async () => {
      const deps = createMockDeps({
        balanceConfig: { reservationTtlMs: 10_000 },
        renewBalanceReservation: jest
          .fn()
          .mockRejectedValueOnce(new Error('DB unavailable'))
          .mockResolvedValue(undefined),
      });

      const reservation = await checkBalance({ req, res, txData: baseTxData }, deps);

      await jest.advanceTimersByTimeAsync(5_000);
      expect(deps.renewBalanceReservation).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(500);
      expect(deps.renewBalanceReservation).toHaveBeenCalledTimes(2);
      await jest.advanceTimersByTimeAsync(4_999);
      expect(deps.renewBalanceReservation).toHaveBeenCalledTimes(2);

      await reservation.release();
    });

    it('renews from the stored expiry when the admission write is slow', async () => {
      const deps = createMockDeps({
        balanceConfig: { reservationTtlMs: 10_000 },
        reserveBalance: jest.fn(
          () =>
            new Promise((resolve) =>
              setTimeout(() => resolve({ reserved: true, balance: 1000 }), 3_000),
            ),
        ),
      });

      const admission = checkBalance({ req, res, txData: baseTxData }, deps);
      await jest.advanceTimersByTimeAsync(3_000);
      const reservation = await admission;

      await jest.advanceTimersByTimeAsync(1_999);
      expect(deps.renewBalanceReservation).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(1);
      expect(deps.renewBalanceReservation).toHaveBeenCalledTimes(1);

      await reservation.release();
    });

    it('renews from the stored expiry when a renewal write is slow', async () => {
      const deps = createMockDeps({
        balanceConfig: { reservationTtlMs: 10_000 },
        renewBalanceReservation: jest.fn(
          () => new Promise<void>((resolve) => setTimeout(resolve, 3_000)),
        ),
      });

      const reservation = await checkBalance({ req, res, txData: baseTxData }, deps);

      await jest.advanceTimersByTimeAsync(5_000);
      expect(deps.renewBalanceReservation).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(4_999);
      expect(deps.renewBalanceReservation).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(1);
      expect(deps.renewBalanceReservation).toHaveBeenCalledTimes(2);

      await reservation.release();
    });

    it('keeps the renewal delay within the timer range for a very long TTL', async () => {
      const deps = createMockDeps({ balanceConfig: { reservationTtlMs: 6_000_000_000 } });

      const reservation = await checkBalance({ req, res, txData: baseTxData }, deps);
      await jest.advanceTimersByTimeAsync(60_000);

      expect(deps.renewBalanceReservation).not.toHaveBeenCalled();
      await reservation.release();
    });

    it('raises a TTL below the minimum so renewal stays bounded', async () => {
      const deps = createMockDeps({ balanceConfig: { reservationTtlMs: 1 } });
      const before = Date.now();

      const reservation = await checkBalance({ req, res, txData: baseTxData }, deps);
      expect(reserveRequest(deps).expiresAt.getTime()).toBe(
        before + MIN_BALANCE_RESERVATION_TTL_MS,
      );

      await jest.advanceTimersByTimeAsync(MIN_BALANCE_RESERVATION_TTL_MS / 2 - 1);
      expect(deps.renewBalanceReservation).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(1);
      expect(deps.renewBalanceReservation).toHaveBeenCalledTimes(1);

      await reservation.release();
    });

    it('does not renew a zero-cost admission, which holds nothing', async () => {
      const deps = createMockDeps({ balanceConfig: { reservationTtlMs: 10_000 } });

      const reservation = await checkBalance(
        { req, res, txData: { ...baseTxData, amount: 0 } },
        deps,
      );
      await jest.advanceTimersByTimeAsync(50_000);

      expect(deps.renewBalanceReservation).not.toHaveBeenCalled();
      await reservation.release();
    });
  });

  describe('lazy balance initialization', () => {
    it('creates a missing record from startBalance', async () => {
      const deps = createMockDeps({ balanceConfig: { startBalance: 5000 } });

      await checkBalance({ req, res, txData: baseTxData }, deps);

      expect(reserveRequest(deps).initialBalance).toEqual({
        user: 'user-1',
        tokenCredits: 5000,
        allotment: 5000,
        allottedAt: expect.any(Date),
        lastRefill: expect.any(Date),
      });
    });

    it('includes auto-refill fields when configured', async () => {
      const deps = createMockDeps({
        balanceConfig: {
          startBalance: 5000,
          autoRefillEnabled: true,
          refillIntervalValue: 1,
          refillIntervalUnit: 'days',
          refillAmount: 1000,
        },
      });

      await checkBalance({ req, res, txData: baseTxData }, deps);

      expect(reserveRequest(deps).initialBalance).toEqual({
        user: 'user-1',
        tokenCredits: 5000,
        allotment: 5000,
        allottedAt: expect.any(Date),
        autoRefillEnabled: true,
        refillIntervalValue: 1,
        refillIntervalUnit: 'days',
        refillAmount: 1000,
        refillAnchor: null,
        lastRefill: expect.any(Date),
      });
    });

    it('omits auto-refill fields when the refill config is partial', async () => {
      const deps = createMockDeps({
        balanceConfig: { startBalance: 5000, autoRefillEnabled: true },
      });

      await checkBalance({ req, res, txData: baseTxData }, deps);

      expect(reserveRequest(deps).initialBalance).toEqual({
        user: 'user-1',
        tokenCredits: 5000,
        allotment: 5000,
        allottedAt: expect.any(Date),
        lastRefill: expect.any(Date),
      });
    });

    it('creates a record with a startBalance of 0', async () => {
      const deps = createMockDeps({ balanceConfig: { startBalance: 0 } });

      await checkBalance({ req, res, txData: baseTxData }, deps);

      expect(reserveRequest(deps).initialBalance).toEqual({
        user: 'user-1',
        tokenCredits: 0,
        allotment: 0,
        allottedAt: expect.any(Date),
        lastRefill: expect.any(Date),
      });
    });

    it.each([
      ['no balance config', undefined],
      ['no startBalance', {}],
    ])(
      'throws a TOKEN_BALANCE violation for a missing record with %s',
      async (_case, balanceConfig) => {
        const deps = createMockDeps({
          reserveBalance: jest.fn().mockResolvedValue(null),
          balanceConfig,
        });

        await expect(checkBalance({ req, res, txData: baseTxData }, deps)).rejects.toThrow();
        expect(reserveRequest(deps).initialBalance).toBeUndefined();
        expect(deps.logViolation).toHaveBeenCalledWith(
          req,
          res,
          ViolationTypes.TOKEN_BALANCE,
          expect.objectContaining({ balance: 0 }),
          0,
        );
      },
    );
  });

  describe('balance reservations of a turn', () => {
    const createReservation = () => {
      const reservation: BalanceReservation = { release: jest.fn().mockResolvedValue(undefined) };
      return reservation;
    };

    it('releases an admission that settles after the release was requested', async () => {
      const reservations = createBalanceReservations();
      const reservation = createReservation();
      let admit: (value: BalanceReservation) => void = () => undefined;
      reservations.track(new Promise<BalanceReservation>((resolve) => (admit = resolve)));

      const released = reservations.release();
      expect(reservation.release).not.toHaveBeenCalled();
      admit(reservation);
      await released;

      expect(reservation.release).toHaveBeenCalledTimes(1);
    });

    it('releases nothing for a refused admission and does not reject', async () => {
      const reservations = createBalanceReservations();
      const refused = Promise.reject(new Error('insufficient'));

      await expect(reservations.track(refused)).rejects.toThrow('insufficient');
      await expect(reservations.release()).resolves.toBeUndefined();
    });

    it('releases each tracked reservation once across repeated releases', async () => {
      const reservations = createBalanceReservations();
      const first = createReservation();
      const second = createReservation();

      await reservations.track(Promise.resolve(first));
      await reservations.release();
      await reservations.track(Promise.resolve(second));
      await reservations.release();
      await reservations.release();

      expect(first.release).toHaveBeenCalledTimes(1);
      expect(second.release).toHaveBeenCalledTimes(1);
    });

    it('keeps reservations held until background work settles, even when it fails', async () => {
      const reservations = createBalanceReservations();
      const reservation = createReservation();
      let finishWork: (error: Error) => void = () => undefined;
      await reservations.track(Promise.resolve(reservation));
      reservations.holdUntil(new Promise((_resolve, reject) => (finishWork = reject)));

      const released = reservations.release();
      await new Promise((resolve) => setImmediate(resolve));
      expect(reservation.release).not.toHaveBeenCalled();
      finishWork(new Error('background run failed'));
      await released;

      expect(reservation.release).toHaveBeenCalledTimes(1);
    });

    it('releases the turn reservations whether the turn resolves or throws', async () => {
      const kept = createReservation();
      const failed = createReservation();

      await expect(
        withBalanceReservations(async (reservations) => {
          await reservations.track(Promise.resolve(kept));
          return 'done';
        }),
      ).resolves.toBe('done');
      await expect(
        withBalanceReservations(async (reservations) => {
          await reservations.track(Promise.resolve(failed));
          throw new Error('turn failed');
        }),
      ).rejects.toThrow('turn failed');

      expect(kept.release).toHaveBeenCalledTimes(1);
      expect(failed.release).toHaveBeenCalledTimes(1);
    });
  });

  describe('against a real balance store', () => {
    let mongoServer: MongoMemoryServer;
    let Balance: mongoose.Model<IBalance>;
    let methods: ReturnType<typeof createMethods>;

    beforeAll(async () => {
      mongoServer = await MongoMemoryServer.create();
      await mongoose.connect(mongoServer.getUri());
      createModels(mongoose);
      Balance = mongoose.models.Balance as mongoose.Model<IBalance>;
      methods = createMethods(mongoose, {
        matchModelName: (model, endpoint) => matchModelName(model, endpoint as EModelEndpoint),
        findMatchingPattern: (model, values) => findMatchingPattern(model, values) ?? undefined,
      });
    });

    afterAll(async () => {
      await mongoose.disconnect();
      await mongoServer?.stop();
    });

    beforeEach(async () => {
      await mongoose.connection.dropDatabase();
    });

    const realDeps = (balanceConfig?: BalanceConfig): CheckBalanceDeps => ({
      getMultiplier: () => 1,
      reserveBalance: methods.reserveBalance,
      renewBalanceReservation: methods.renewBalanceReservation,
      releaseBalanceReservation: methods.releaseBalanceReservation,
      logViolation: jest.fn().mockResolvedValue(undefined),
      balanceConfig,
    });

    const admitConcurrently = (user: string, count: number, deps: CheckBalanceDeps, amount = 400) =>
      Promise.allSettled(
        Array.from({ length: count }, () =>
          checkBalance({ req, res, txData: { ...baseTxData, user, amount } }, deps),
        ),
      );

    const admittedOf = (outcomes: PromiseSettledResult<BalanceReservation>[]) =>
      outcomes.flatMap((outcome) => (outcome.status === 'fulfilled' ? [outcome.value] : []));

    it('admits concurrent requests only against credits no in-flight request holds', async () => {
      const user = new mongoose.Types.ObjectId().toString();
      await Balance.create({ user, tokenCredits: 1000 });
      const deps = realDeps();

      const admitted = admittedOf(await admitConcurrently(user, 20, deps));

      expect(admitted).toHaveLength(2);
      expect(deps.logViolation).toHaveBeenCalledTimes(18);

      await Promise.all(admitted.map((reservation) => reservation.release()));
      expect(admittedOf(await admitConcurrently(user, 3, deps))).toHaveLength(2);
    });

    it('admits every request of a funded concurrent burst', async () => {
      const user = new mongoose.Types.ObjectId().toString();
      await Balance.create({ user, tokenCredits: 100_000 });

      const outcomes = await admitConcurrently(user, 40, realDeps(), 100);

      expect(admittedOf(outcomes)).toHaveLength(40);
    });

    it('refills once for concurrent requests arriving in one refill window', async () => {
      const user = new mongoose.Types.ObjectId().toString();
      await Balance.create({
        user,
        tokenCredits: 5,
        autoRefillEnabled: true,
        refillAmount: 1000,
        refillIntervalValue: 30,
        refillIntervalUnit: 'days',
        lastRefill: new Date('2020-01-01T00:00:00.000Z'),
      });

      const outcomes = await admitConcurrently(user, 10, realDeps());

      expect(admittedOf(outcomes)).toHaveLength(2);
      const stored = await Balance.findOne({ user }).lean();
      expect(stored?.tokenCredits).toBe(1005);
      const refills = await methods.getTransactions({ user, context: 'autoRefill' });
      expect(refills).toHaveLength(1);
    });

    it.each([
      ['increased', 2000, true, 'reset' as const, 2000],
      ['decreased', 400, true, 'reset' as const, 400],
      ['disabled', 1000, false, 'reset' as const, 500],
      ['changed to additive', 1000, true, 'add' as const, 500],
    ])(
      'uses the %s current policy for direct admission without a balance read',
      async (_case, refillAmount, autoRefillEnabled, refillMode, expectedCredits) => {
        const user = new mongoose.Types.ObjectId().toString();
        const lastRefill = new Date('2020-01-01');
        await Balance.create({
          user,
          tokenCredits: 500,
          autoRefillEnabled: true,
          refillMode: 'reset',
          refillAmount: 1000,
          refillIntervalValue: 1,
          refillIntervalUnit: 'weeks',
          lastRefill,
        });
        const reservation = await checkBalance(
          { req, res, txData: { ...baseTxData, user, amount: 100 } },
          realDeps({
            startBalance: 9999,
            refillAmount,
            autoRefillEnabled,
            refillMode,
            refillIntervalValue: 1,
            refillIntervalUnit: 'weeks',
          }),
        );
        await reservation.release();
        expect((await Balance.findOne({ user }).lean())?.tokenCredits).toBe(expectedCredits);
        const ledger = await methods.getTransactions({ user, context: 'balanceReset' });
        expect(ledger).toHaveLength(autoRefillEnabled && refillMode === 'reset' ? 1 : 0);
      },
    );

    it('preserves the period and held credits when policy is synchronized before concurrent admissions', async () => {
      const user = new mongoose.Types.ObjectId().toString();
      const lastRefill = new Date();
      await Balance.create({
        user,
        tokenCredits: 500,
        autoRefillEnabled: true,
        refillMode: 'reset',
        refillAmount: 1000,
        allotment: 1000,
        refillIntervalValue: 1,
        refillIntervalUnit: 'weeks',
        lastRefill,
        reservations: [{ id: 'held', amount: 400, expiresAt: new Date(Date.now() + 60_000) }],
        reservedCredits: 400,
      });
      const deps = realDeps({
        startBalance: 9999,
        autoRefillEnabled: true,
        refillMode: 'reset',
        refillAmount: 2000,
        refillIntervalValue: 1,
        refillIntervalUnit: 'weeks',
      });
      const admitted = admittedOf(await admitConcurrently(user, 10, deps, 100));
      expect(admitted).toHaveLength(1);
      await Promise.all(admitted.map((reservation) => reservation.release()));
      const record = await Balance.findOne({ user }).select('+reservedCredits').lean();
      expect(record).toMatchObject({
        tokenCredits: 500,
        reservedCredits: 400,
        refillAmount: 2000,
        allotment: 1000,
        lastRefill,
      });
      expect(await methods.getTransactions({ user, context: 'balanceReset' })).toHaveLength(0);
    });

    it('clears a removed anchor during admission instead of retrying until it fails', async () => {
      const user = new mongoose.Types.ObjectId().toString();
      const lastRefill = new Date();
      const policy = {
        autoRefillEnabled: true,
        refillMode: 'reset' as const,
        refillAmount: 1000,
        refillIntervalValue: 1,
        refillIntervalUnit: 'weeks' as const,
      };
      await Balance.create({
        user,
        ...policy,
        tokenCredits: 500,
        lastRefill,
        refillAnchor: '2026-01-05T00:00:00Z',
      });

      const reservation = await checkBalance(
        { req, res, txData: { ...baseTxData, user, amount: 100 } },
        realDeps({ startBalance: 1000, ...policy }),
      );
      await reservation.release();

      const record = await Balance.findOne({ user }).lean();
      expect(record).toMatchObject({ tokenCredits: 500, refillAnchor: null, lastRefill });
    });

    it('lazily initializes a missing record and reserves against it', async () => {
      const user = new mongoose.Types.ObjectId().toString();
      const deps = realDeps({ startBalance: 1000 });

      await checkBalance({ req, res, txData: { ...baseTxData, user, amount: 400 } }, deps);
      const outcomes = await admitConcurrently(user, 4, deps);

      expect(admittedOf(outcomes)).toHaveLength(1);
      const stored = await Balance.findOne({ user }).select('+reservedCredits').lean();
      expect(stored?.tokenCredits).toBe(1000);
      expect(stored?.reservedCredits).toBe(800);
    });

    it('matches the checked price to the charged price across endpoints, configs, tiers, and callers', async () => {
      const pricing = {
        getMultiplier: methods.getMultiplier,
        getCacheMultiplier: methods.getCacheMultiplier,
      };
      const realPricingDeps = (): CheckBalanceDeps => ({
        getMultiplier: (params) =>
          methods.getMultiplier(params as Parameters<typeof methods.getMultiplier>[0]),
        reserveBalance: methods.reserveBalance,
        renewBalanceReservation: methods.renewBalanceReservation,
        releaseBalanceReservation: methods.releaseBalanceReservation,
        logViolation: jest.fn().mockResolvedValue(undefined),
      });

      const fetchedConfig = processModelData({
        data: [
          {
            id: 'openai/gpt-4o',
            context_length: 128_000,
            pricing: { prompt: '0.000003', completion: '0.000012' },
          },
          {
            id: 'anthropic/claude-sonnet-4-5',
            context_length: 200_000,
            pricing: {
              prompt: '0.000006',
              completion: '0.00003',
              overrides: [
                { min_prompt_tokens: 200_000, prompt: '0.000012', completion: '0.00006' },
              ],
            },
          },
          {
            id: 'openai/gpt-4o-unpriced',
            context_length: 128_000,
            pricing: { completion: '0.00001' },
          },
        ],
      });
      const vertexCarbonRates = getGoogleTokenConfig('gemini-4-carbon', undefined, 'us-central1')!;

      const cases: ReadonlyArray<{
        label: string;
        endpoint: string;
        model: string;
        amount: number;
        endpointTokenConfig?: EndpointTokenConfig;
      }> = [
        // Custom endpoints named like price-table keys (over-held and under-held before fix)
        { label: 'deepseek/gpt-4o', endpoint: 'deepseek', model: 'gpt-4o', amount: 10_000 },
        {
          label: 'deepseek/deepseek-chat',
          endpoint: 'deepseek',
          model: 'deepseek-chat',
          amount: 10_000,
        },
        { label: 'kimi/gpt-4o-mini', endpoint: 'kimi', model: 'gpt-4o-mini', amount: 10_000 },
        { label: 'grok/claude-opus-4', endpoint: 'grok', model: 'claude-opus-4', amount: 10_000 },
        { label: 'qwen/gpt-4.5', endpoint: 'qwen', model: 'gpt-4.5', amount: 10_000 },
        {
          label: 'moonshot/gpt-5.4-pro long',
          endpoint: 'moonshot',
          model: 'gpt-5.4-pro',
          amount: 300_000,
        },
        {
          label: 'gemini/gemini-3.1 long',
          endpoint: 'gemini',
          model: 'gemini-3.1-pro-preview',
          amount: 250_000,
        },
        { label: 'o1/o1', endpoint: 'o1', model: 'o1', amount: 10_000 },
        { label: 'o3/o3', endpoint: 'o3', model: 'o3', amount: 10_000 },
        { label: 'glm-5/glm-5', endpoint: 'glm-5', model: 'glm-5', amount: 10_000 },
        { label: 'prototype endpoint key', endpoint: 'toString', model: 'gpt-4o', amount: 10_000 },
        {
          label: 'custom unknown model',
          endpoint: 'deepseek',
          model: 'corp-custom-model',
          amount: 10_000,
        },
        { label: 'non-colliding custom', endpoint: 'MyGateway', model: 'gpt-4o', amount: 10_000 },
        // Built-in endpoints including Bedrock, Google, Vertex
        { label: 'openAI', endpoint: EModelEndpoint.openAI, model: 'gpt-4o', amount: 10_000 },
        {
          label: 'azureOpenAI',
          endpoint: EModelEndpoint.azureOpenAI,
          model: 'gpt-4o',
          amount: 10_000,
        },
        {
          label: 'anthropic',
          endpoint: EModelEndpoint.anthropic,
          model: 'claude-sonnet-4-5',
          amount: 10_000,
        },
        {
          label: 'bedrock long-input',
          endpoint: EModelEndpoint.bedrock,
          model: 'us.openai.gpt-6.1-terra',
          amount: 300_000,
        },
        {
          label: 'google models/ prefix',
          endpoint: EModelEndpoint.google,
          model: 'models/gemini-2.5-pro',
          amount: 10_000,
        },
        {
          label: 'vertexai regional',
          endpoint: Providers.VERTEXAI,
          model: 'gemini-4-carbon',
          amount: 10_000,
          endpointTokenConfig: { 'gemini-4-carbon': vertexCarbonRates },
        },
        { label: 'agents', endpoint: EModelEndpoint.agents, model: 'gpt-4o', amount: 10_000 },
        { label: 'custom', endpoint: EModelEndpoint.custom, model: 'gpt-4o', amount: 10_000 },
        // Own tokenConfig variants on colliding custom endpoint
        {
          label: 'tokenConfig both',
          endpoint: 'deepseek',
          model: 'gpt-4o',
          amount: 10_000,
          endpointTokenConfig: toBillingTokenConfig({
            'gpt-4o': { prompt: 7, completion: 20, context: 128_000 },
          }),
        },
        {
          label: 'tokenConfig prompt-only',
          endpoint: 'deepseek',
          model: 'gpt-4o',
          amount: 10_000,
          endpointTokenConfig: { 'gpt-4o': { prompt: 7 } },
        },
        {
          label: 'tokenConfig completion-only',
          endpoint: 'deepseek',
          model: 'gpt-4o',
          amount: 10_000,
          endpointTokenConfig: { 'gpt-4o': { completion: 20 } },
        },
        {
          label: 'tokenConfig no price',
          endpoint: 'deepseek',
          model: 'gpt-4o',
          amount: 10_000,
          endpointTokenConfig: { 'gpt-4o': { context: 128_000 } },
        },
        {
          label: 'tokenConfig wildcard with prompt',
          endpoint: 'deepseek',
          model: 'gpt-4o',
          amount: 10_000,
          endpointTokenConfig: toBillingTokenConfig({
            '*': { prompt: 4, completion: 12, context: 128_000 },
          }),
        },
        {
          label: 'tokenConfig wildcard completion-only',
          endpoint: 'deepseek',
          model: 'gpt-4o',
          amount: 10_000,
          endpointTokenConfig: { '*': { completion: 12 } },
        },
        // Fetched price list variants on colliding custom endpoint
        {
          label: 'fetched :nitro',
          endpoint: 'deepseek',
          model: 'openai/gpt-4o:nitro',
          amount: 10_000,
          endpointTokenConfig: fetchedConfig,
        },
        {
          label: 'fetched long-input tier',
          endpoint: 'deepseek',
          model: 'anthropic/claude-sonnet-4-5',
          amount: 250_000,
          endpointTokenConfig: fetchedConfig,
        },
        {
          label: 'fetched missing prompt fallback',
          endpoint: 'deepseek',
          model: 'openai/gpt-4o-unpriced',
          amount: 10_000,
          endpointTokenConfig: fetchedConfig,
        },
        // Free models on colliding custom endpoint
        {
          label: 'freeOfCharge',
          endpoint: 'deepseek',
          model: 'gpt-4o',
          amount: 10_000,
          endpointTokenConfig: toFreeTokenConfig(),
        },
        {
          label: 'zero admin price',
          endpoint: 'deepseek',
          model: 'gpt-4o',
          amount: 10_000,
          endpointTokenConfig: toBillingTokenConfig({
            'gpt-4o': { prompt: 0, completion: 0, context: 128_000 },
          }),
        },
      ];

      const deps = realPricingDeps();
      for (const row of cases) {
        const { label, endpoint, model, amount, endpointTokenConfig } = row;
        const stdEntries = prepareTokenSpend(
          { user: 'u', model, context: 'message', conversationId: 'c', endpointTokenConfig },
          { promptTokens: amount },
          pricing,
        );
        const structEntries = prepareStructuredTokenSpend(
          { user: 'u', model, context: 'message', conversationId: 'c', endpointTokenConfig },
          { promptTokens: { input: amount, write: 0, read: 0 } },
          pricing,
        );
        const charged = Math.abs(stdEntries[0].tokenValue);
        expect(Math.abs(structEntries[0].tokenValue)).toBe(charged);

        // Exact balance must be admitted and match the real single-transaction debit.
        const exactUser = new mongoose.Types.ObjectId().toString();
        await Balance.create({ user: exactUser, tokenCredits: charged });
        const held = await checkBalance(
          {
            req,
            res,
            txData: {
              user: exactUser,
              endpoint,
              model,
              tokenType: 'prompt',
              amount,
              endpointTokenConfig,
            },
          },
          deps,
        );
        expect({ label, checked: held.credits }).toEqual({ label, checked: charged });
        await held.release();

        const txResult = await methods.createTransaction({
          user: exactUser,
          model,
          tokenType: 'prompt',
          rawAmount: -amount,
          inputTokenCount: amount,
          endpointTokenConfig,
          balance: { enabled: true },
          transactions: { enabled: true },
        });
        expect({ label, debited: Math.abs(txResult?.prompt ?? 0) }).toEqual({
          label,
          debited: charged,
        });

        // One credit short of the first charge must never be admitted.
        if (charged > 0) {
          const shortUser = new mongoose.Types.ObjectId().toString();
          await Balance.create({ user: shortUser, tokenCredits: charged - 1 });
          await expect(
            checkBalance(
              {
                req,
                res,
                txData: {
                  user: shortUser,
                  endpoint,
                  model,
                  tokenType: 'prompt',
                  amount,
                  endpointTokenConfig,
                },
              },
              deps,
            ),
          ).rejects.toThrow(
            JSON.stringify({
              type: ViolationTypes.TOKEN_BALANCE,
              balance: charged - 1,
              tokenCost: charged,
              promptTokens: amount,
            }),
          );
        }
      }

      // Every price-table key used as a custom endpoint name must match the charged price.
      const gpt4oCharge = Math.abs(
        prepareTokenSpend(
          { user: 'u', model: 'gpt-4o', context: 'message', conversationId: 'c' },
          { promptTokens: 10_000 },
          pricing,
        )[0].tokenValue,
      );
      const opusCharge = Math.abs(
        prepareTokenSpend(
          { user: 'u', model: 'claude-opus-4', context: 'message', conversationId: 'c' },
          { promptTokens: 10_000 },
          pricing,
        )[0].tokenValue,
      );
      const probeDeps: CheckBalanceDeps = {
        getMultiplier: deps.getMultiplier,
        reserveBalance: jest.fn().mockResolvedValue({ reserved: true, balance: 1_000_000 }),
        renewBalanceReservation: jest.fn().mockResolvedValue(undefined),
        releaseBalanceReservation: jest.fn().mockResolvedValue(undefined),
        logViolation: jest.fn().mockResolvedValue(undefined),
      };
      for (const endpoint of Object.keys(tokenValues)) {
        const gpt4oHeld = await checkBalance(
          {
            req,
            res,
            txData: { user: 'u', endpoint, model: 'gpt-4o', tokenType: 'prompt', amount: 10_000 },
          },
          probeDeps,
        );
        const opusHeld = await checkBalance(
          {
            req,
            res,
            txData: {
              user: 'u',
              endpoint,
              model: 'claude-opus-4',
              tokenType: 'prompt',
              amount: 10_000,
            },
          },
          probeDeps,
        );
        expect({ endpoint, gpt4o: gpt4oHeld.credits, opus: opusHeld.credits }).toEqual({
          endpoint,
          gpt4o: gpt4oCharge,
          opus: opusCharge,
        });
      }

      // Both createAgentRunBalance callers (admitTurn for chat, admit for Agent API runs).
      const runBalance = createAgentRunBalance({
        getMultiplier: deps.getMultiplier,
        reserveBalance: methods.reserveBalance,
        renewBalanceReservation: methods.renewBalanceReservation,
        takeBalanceReservation: methods.takeBalanceReservation,
        releaseBalanceReservation: methods.releaseBalanceReservation,
        logViolation: jest.fn().mockResolvedValue(undefined),
      });
      const enabled = { balance: { enabled: true } };
      const chatUser = new mongoose.Types.ObjectId().toString();
      await Balance.create({ user: chatUser, tokenCredits: 100_000 });
      const chatHold = await runBalance.admitTurn({
        req: {},
        res: {},
        user: chatUser,
        appConfig: enabled,
        endpoint: 'deepseek',
        model: 'gpt-4o',
        tokens: 10_000,
      });
      expect(
        (await methods.findBalanceByUser(chatUser, { includeReservedCredits: true }))
          ?.reservedCredits,
      ).toBe(gpt4oCharge);
      await chatHold?.release();

      // Agent API run on deepseek/claude-opus-4 must not slip through on an underfunded balance,
      // and deepseek/gpt-4o must not be refused when the balance covers the charged prompt cost.
      const shortApiUser = new mongoose.Types.ObjectId().toString();
      await Balance.create({ user: shortApiUser, tokenCredits: 10 });
      await expect(
        runBalance.admit({
          req: {},
          res: {},
          user: shortApiUser,
          appConfig: enabled,
          agent: { endpoint: 'deepseek', model: 'claude-opus-4' },
          prompt: 'Hi',
        }),
      ).rejects.toBeInstanceOf(AgentRunBalanceError);

      const fundedApiUser = new mongoose.Types.ObjectId().toString();
      await Balance.create({ user: fundedApiUser, tokenCredits: 15 });
      const apiHold = await runBalance.admit({
        req: {},
        res: {},
        user: fundedApiUser,
        appConfig: enabled,
        agent: { endpoint: 'deepseek', model: 'gpt-4o' },
        prompt: 'Hi',
      });
      expect(apiHold).toBeDefined();
      await apiHold?.release();
    });
  });
});

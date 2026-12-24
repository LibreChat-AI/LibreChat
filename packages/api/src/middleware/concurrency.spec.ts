import type { RunTrigger } from '~/agents/authority/trigger';
import type * as Concurrency from './concurrency';

const MINUTE = 60_000;

describe('concurrent message limit', () => {
  const env = process.env;
  let limiter: typeof Concurrency;

  beforeEach(async () => {
    process.env = {
      ...env,
      USE_REDIS: 'false',
      LIMIT_CONCURRENT_MESSAGES: 'true',
      CONCURRENT_MESSAGE_MAX: '2',
    };
    jest.resetModules();
    limiter = await import('./concurrency');
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
    process.env = env;
  });

  const request = () => ({ user: { id: 'user-1' } });

  it('counts a run for as long as it lasts and frees only that run’s slot', async () => {
    const first = request();
    const second = request();
    await limiter.checkAndIncrementPendingRequest(first);
    await limiter.checkAndIncrementPendingRequest(second);

    await jest.advanceTimersByTimeAsync(10 * MINUTE);
    expect(await limiter.checkAndIncrementPendingRequest(request())).toEqual({
      allowed: false,
      pendingRequests: 2,
      limit: 2,
    });

    await limiter.decrementPendingRequest(first);
    await limiter.decrementPendingRequest(first);
    expect((await limiter.checkAndIncrementPendingRequest(request())).allowed).toBe(true);
    expect((await limiter.checkAndIncrementPendingRequest(request())).allowed).toBe(false);
  });

  it('tells whose slot is free once another run can take it', async () => {
    const [first, second] = [request(), request()];
    await limiter.checkAndIncrementPendingRequest(first);
    await limiter.checkAndIncrementPendingRequest(second);
    const taken: Array<Promise<[string, boolean]>> = [];
    const unsubscribe = limiter.onPlaceFreed((userId) =>
      taken.push(
        limiter
          .checkAndIncrementPendingRequest(request())
          .then(({ allowed }): [string, boolean] => [userId, allowed]),
      ),
    );
    await limiter.decrementPendingRequest(first);
    await limiter.decrementPendingRequest(first);
    unsubscribe();
    await limiter.decrementPendingRequest(second);

    expect(await Promise.all(taken)).toEqual([['user-1', true]]);
  });

  describe('for runs outside events start', () => {
    const event = async (
      id = 'user-1',
      { type = 'issue.opened', source = 'subscription', field = 'agentTrigger' } = {},
    ) => {
      const { captureChatTurnOrigin } = await import('~/agents/chat/origin');
      const req = { user: { id } };
      const event = { id: 'evt', type, occurredAt: 1, source: { type: source, id: 'sub' } };
      captureChatTurnOrigin(req, { triggered: true, body: { [field]: { event } } });
      return req;
    };
    const take = async (req: Concurrency.PendingRequest, resumed?: RunTrigger) =>
      (await limiter.checkAndIncrementPendingRequest(req, resumed)).allowed;

    it('keeps them apart from chats, two for each person', async () => {
      const first = await event();
      expect(await take(first)).toBe(true);
      expect(await take(await event('user-1', { source: 'remote_api_key' }))).toBe(true);
      expect(await take(await event())).toBe(false);
      expect(await take(await event('user-2'))).toBe(true);

      expect(await take(request())).toBe(true);
      expect(await take(request())).toBe(true);
      expect(await take(request())).toBe(false);

      await limiter.decrementPendingRequest(first);
      expect(await take(await event('user-1', { field: 'agentEventDelivery' }))).toBe(true);
    });

    it('counts a run its owner asked for, and one the server made, as a chat', async () => {
      const { MANUAL_SUBSCRIPTION_EVENT } = await import('~/agents/authority/context');
      expect(await take(await event('user-1', { type: MANUAL_SUBSCRIPTION_EVENT }))).toBe(true);
      expect(await take(await event('user-1', { source: 'internal' }))).toBe(true);
      expect(await take(request())).toBe(false);
      expect(await take(await event())).toBe(true);
    });

    it('gives a paused run a place of its own kind when a person resumes it', async () => {
      const delivery = { event: { id: 'evt', type: 'issue.opened', occurredAt: 1 } };
      const subject = { kind: 'subscription', id: 'sub' } as const;
      await take(request());
      await take(request());
      expect(await take(request(), { subject, delivery })).toBe(true);
      expect(await take(await event())).toBe(true);
      expect(await take(await event())).toBe(false);
      expect(await take(request(), { subject: { kind: 'schedule', id: 's' }, delivery })).toBe(
        false,
      );
    });

    it('lets an approved run go on past the limits, and the next event waits for both', async () => {
      const resumed: RunTrigger = {
        subject: { kind: 'subscription', id: 'sub' },
        delivery: { event: { id: 'evt', type: 'issue.opened', occurredAt: 1 } },
      };
      const limited = <T extends object>(req: T) => ({
        ...req,
        config: {
          endpoints: { agents: { events: { runs: { concurrentPerUser: 1, concurrent: 1 } } } },
        },
      });
      const next = async () => limited(await event());
      const [going, approved] = [await next(), limited(request())];
      expect(await take(going)).toBe(true);
      expect(await take(approved, resumed)).toBe(true);

      await limiter.decrementPendingRequest(going);
      expect(await take(await next())).toBe(false);
      await limiter.decrementPendingRequest(approved);
      expect(await take(await next())).toBe(true);
    });

    it('stops at the deployment’s limit and gives back the person’s place', async () => {
      const limited = async (id: string) => ({
        ...(await event(id)),
        config: { endpoints: { agents: { events: { runs: { concurrent: 1 } } } } },
      });
      const first = await limited('user-1');
      const freed: string[] = [];
      const unsubscribe = limiter.onPlaceFreed((userId) => void freed.push(userId));
      expect(await take(first)).toBe(true);
      expect(await take(await limited('user-2'))).toBe(false);
      expect(await take(await limited('user-2'))).toBe(false);
      expect(freed).toEqual([]);
      await limiter.decrementPendingRequest(first);
      unsubscribe();
      expect(freed).toEqual(['user-1']);
      expect(await take(await event('user-2'))).toBe(true);
      expect(await take(await event('user-2'))).toBe(true);
    });

    it('holds with the limit on messages off, and 0 turns it off', async () => {
      process.env.LIMIT_CONCURRENT_MESSAGES = 'false';
      jest.resetModules();
      limiter = await import('./concurrency');
      const run = async (concurrentPerUser?: number) => ({
        ...(await event()),
        config: { endpoints: { agents: { events: { runs: { concurrentPerUser } } } } },
      });
      expect(await take(await run())).toBe(true);
      expect(await take(await run())).toBe(true);
      expect(await take(await run())).toBe(false);
      expect(await take(request())).toBe(true);
      expect(await take(await run(3))).toBe(true);
      expect(await take(await run(0))).toBe(true);
    });

    it('starts none while the store of places fails, and still lets the person chat', async () => {
      const slots = await import('~/agents/limits/slots');
      jest.spyOn(slots, 'createRunSlots').mockReturnValue({
        ...slots.createRunSlots(),
        acquire: () => Promise.reject(new Error('down')),
      });
      expect(await take(await event())).toBe(false);
      expect(await take(request())).toBe(true);
    });
  });
});

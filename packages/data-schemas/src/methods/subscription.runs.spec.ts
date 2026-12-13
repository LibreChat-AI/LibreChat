import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { SubscriptionIdentity } from 'librechat-data-provider';
import type { Model } from 'mongoose';
import type { SubscriptionDraft, Subscriptions } from './subscription';
import type { SubscriptionRecord } from '~/models/subscription';
import { _resetStrictCache } from '~/models/plugins/tenantIsolation';
import { runAsSystem, tenantStorage } from '~/config/tenantContext';
import { createSubscriptionGrantStorage } from './runGrant';
import { createSubscriptions } from './subscription';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

const DB_SETUP_TIMEOUT_MS = 60_000;
const TENANT = 'tenant-a';
const owner = new mongoose.Types.ObjectId().toString();
const other = new mongoose.Types.ObjectId().toString();
const hour = new Date('2026-11-24T10:00:00.000Z');
const later = (minutes: number) => new Date(hour.getTime() + minutes * 60_000);

let server: MongoMemoryServer;
let Rows: Model<SubscriptionRecord>;
let subscriptions: Subscriptions;

const as = <T>(fn: () => Promise<T>): Promise<T> => tenantStorage.run({ tenantId: TENANT }, fn);

const draft = (overrides: Partial<SubscriptionDraft> = {}): SubscriptionDraft => ({
  connection: 'conn_1',
  agentId: 'agent_1',
  events: ['github.pull_request_review.submitted'],
  target: 'new',
  prompt: 'Read the review.',
  actors: 'write',
  bots: false,
  enabled: true,
  ...overrides,
});

const made = (overrides: Partial<SubscriptionDraft> = {}) =>
  as(() => subscriptions.create(owner, draft(overrides)));

const row = (id: string): Promise<SubscriptionRecord | null> =>
  runAsSystem(async () => Rows.findOne({ id }).lean<SubscriptionRecord>());

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri(), { monitorCommands: true });
}, DB_SETUP_TIMEOUT_MS);

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
}, DB_SETUP_TIMEOUT_MS);

beforeEach(async () => {
  _resetStrictCache();
  subscriptions = createSubscriptions(mongoose);
  Rows = mongoose.models.AgentEventSubscription as Model<SubscriptionRecord>;
  await runAsSystem(async () => Rows.deleteMany({}));
});

describe('take: the runs of one clock hour', () => {
  it('takes runs until the hour holds as many as allowed, then refuses', async () => {
    const { id } = await made();
    const taken = [];
    for (let i = 0; i < 4; i++)
      taken.push(await as(() => subscriptions.take(id, owner, 3, 0, later(i))));
    expect(taken).toEqual(['taken', 'taken', 'taken', 'capped']);
    expect((await row(id))?.usage).toEqual({ hour, runs: 3 });
  });

  it('starts the count again in the next hour', async () => {
    const { id } = await made();
    await as(() => subscriptions.take(id, owner, 1, 0, later(5)));
    expect(await as(() => subscriptions.take(id, owner, 1, 0, later(59)))).toBe('capped');
    expect(await as(() => subscriptions.take(id, owner, 1, 0, later(60)))).toBe('taken');
    expect((await row(id))?.usage).toEqual({ hour: later(60), runs: 1 });
  });

  it('lets no more than the hour allows through a burst of concurrent runs', async () => {
    const { id } = await made();
    const burst = await as(() =>
      Promise.all(Array.from({ length: 12 }, () => subscriptions.take(id, owner, 5, 0, later(1)))),
    );
    expect(burst.filter((result) => result === 'taken')).toHaveLength(5);
    expect((await row(id))?.usage?.runs).toBe(5);
  });

  it('holds a burst that opens a new hour to the same count', async () => {
    const { id } = await made();
    await as(() => subscriptions.take(id, owner, 4, 0, later(-30)));
    const burst = await as(() =>
      Promise.all(Array.from({ length: 10 }, () => subscriptions.take(id, owner, 4, 0, later(2)))),
    );
    expect(burst.filter((result) => result === 'taken')).toHaveLength(4);
    expect((await row(id))?.usage).toEqual({ hour, runs: 4 });
  });

  it('counts a run admitted before the hour turned against the hour it is counted in', async () => {
    const { id } = await made();
    await as(() => subscriptions.take(id, owner, 2, 0, later(61)));
    // Admitted at 10:59, counted after 11:01 was: the count stays in the 11:00 hour.
    expect(await as(() => subscriptions.take(id, owner, 2, 0, later(59)))).toBe('taken');
    expect((await row(id))?.usage).toEqual({ hour: later(60), runs: 2 });
    expect(await as(() => subscriptions.take(id, owner, 2, 0, later(59)))).toBe('capped');
  });

  it("takes nothing from another owner's subscription, a missing one, or an hour of none", async () => {
    const { id } = await made();
    expect(await as(() => subscriptions.take(id, other, 3, 0, later(1)))).toBe('stale');
    expect(await as(() => subscriptions.take('sub_none', owner, 3, 0, later(1)))).toBe('stale');
    expect(await as(() => subscriptions.take(id, owner, 0, 0, later(1)))).toBe('capped');
    expect((await row(id))?.usage).toBeUndefined();
  });

  it('preserves the current hour across an edit but refuses a stale or disabled revision', async () => {
    const { id, revision } = await made();
    await as(() => subscriptions.take(id, owner, 3, revision, hour));
    await as(() => subscriptions.update(id, owner, { enabled: false }));
    expect(await as(() => subscriptions.take(id, owner, 3, revision + 1, hour))).toBe('stale');
    await as(() => subscriptions.update(id, owner, { enabled: true }));
    expect(await as(() => subscriptions.take(id, owner, 3, revision, hour))).toBe('stale');
    expect(await as(() => subscriptions.take(id, owner, 3, revision + 2, hour))).toBe('taken');
    expect((await row(id))?.usage).toEqual({ hour, runs: 2 });
  });

  it('never returns the count with the subscription', async () => {
    const { id } = await made();
    await as(() => subscriptions.take(id, owner, 3, 0, later(1)));
    expect(await as(() => subscriptions.get(id, owner))).not.toHaveProperty('usage');
  });
});

describe('takeManual: the shared hourly counter, fenced by the grant', () => {
  async function granted() {
    const sub = await made();
    const identity: SubscriptionIdentity = {
      subscriptionId: sub.id,
      ownerId: owner,
      tenantId: TENANT,
      agentId: sub.agentId,
      invocationMode: 'delegated',
    };
    const binding = { revision: sub.revision, grant: 'grant-1', expiresAtMs: later(120).getTime() };
    const store = createSubscriptionGrantStorage(mongoose, { now: () => hour.getTime() });
    const confirm = (revision: string, expectedRevision: string | null) =>
      as(() =>
        store.confirmRunGrant({
          identity,
          expectedConfigRevision: sub.revision,
          expectedRevision,
          enrollment: {
            version: 1,
            scheduleRevision: sub.revision,
            revision,
            everything: true,
            consents: [],
            grantedAtMs: hour.getTime(),
            absoluteExpiresAtMs: binding.expiresAtMs,
          },
        }),
      );
    expect(await confirm(binding.grant, null)).toBe(true);
    return { sub, identity, binding, confirm };
  }

  it('sends classic updates without $$NOW and takes one command on a warm successful debit', async () => {
    const { sub, identity, binding } = await granted();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(later(1).getTime());
    const events: mongoose.mongo.CommandStartedEvent[] = [];
    const observe = (event: mongoose.mongo.CommandStartedEvent) => {
      if (event.command[event.commandName] === Rows.collection.collectionName) events.push(event);
    };
    const client = mongoose.connection.getClient();
    client.on('commandStarted', observe);
    try {
      const take = () => as(() => subscriptions.takeManual(identity, binding, 2));
      expect(await take()).toBe('taken');
      expect(events.map((event) => event.commandName)).toEqual(['update', 'update']);
      expect(await take()).toBe('taken');
      expect(events.slice(2).map((event) => event.commandName)).toEqual(['update']);
      expect(await take()).toBe('capped');
      expect(events.slice(3).map((event) => event.commandName)).toEqual([
        'update',
        'update',
        'find',
      ]);
    } finally {
      client.off('commandStarted', observe);
      clock.mockRestore();
    }
    expect(
      events.flatMap(({ command }) => command.updates ?? []).map(({ u }) => Array.isArray(u)),
    ).toEqual([false, false, false, false, false]);
    expect(JSON.stringify(events.map(({ command }) => command))).not.toMatch(/\$\$NOW|\$expr/);
    expect((await row(sub.id))?.usage).toEqual({ hour, runs: 2 });
  });

  it('refuses a wrong partition even in the right tenant context, wrong owner, agent, or revision', async () => {
    const { sub, identity, binding } = await granted();
    jest.spyOn(Date, 'now').mockReturnValue(later(1).getTime());
    for (const wrong of [
      { tenantId: null },
      { tenantId: 'tenant-b' },
      { ownerId: other },
      { agentId: 'another' },
    ]) {
      expect(await as(() => subscriptions.takeManual({ ...identity, ...wrong }, binding, 2))).toBe(
        'stale',
      );
    }
    expect(
      await tenantStorage.run({ tenantId: 'tenant-b' }, () =>
        subscriptions.takeManual(identity, binding, 2),
      ),
    ).toBe('stale');
    expect(await as(() => subscriptions.takeManual(identity, { ...binding, revision: 1 }, 2))).toBe(
      'stale',
    );
    expect((await row(sub.id))?.usage).toBeUndefined();
  });

  it('refuses a superseded grant and a disabled subscription, without debiting either', async () => {
    const { sub, identity, binding, confirm } = await granted();
    jest.spyOn(Date, 'now').mockReturnValue(later(1).getTime());
    expect(await confirm('grant-2', binding.grant)).toBe(true);
    expect(await as(() => subscriptions.takeManual(identity, binding, 2))).toBe('stale');
    await as(() => subscriptions.tally(sub.id, owner, { key: 'automatic', failed: true }, 1));
    expect(
      await as(() => subscriptions.takeManual(identity, { ...binding, grant: 'grant-2' }, 2)),
    ).toBe('stale');
    expect((await row(sub.id))?.usage).toBeUndefined();
  });

  it('does not dispatch the rollover write if expiry passes during a missed increment', async () => {
    const { sub, identity, binding } = await granted();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(binding.expiresAtMs - 1);
    const update = Rows.collection.updateOne.bind(Rows.collection);
    const spy = jest.spyOn(Rows.collection, 'updateOne').mockImplementationOnce(async (...args) => {
      const result = await update(...args);
      clock.mockReturnValue(binding.expiresAtMs);
      return result;
    });
    const take = () => as(() => subscriptions.takeManual(identity, binding, 2));
    expect(await take()).toBe('stale');
    expect(await take()).toBe('stale');
    expect(spy).toHaveBeenCalledTimes(1);
    expect((await row(sub.id))?.usage).toBeUndefined();
  });

  it('does not admit after expiry if an in-flight debit landed', async () => {
    const { sub, identity, binding } = await granted();
    await as(() => subscriptions.take(sub.id, owner, 2, sub.revision, later(119)));
    const clock = jest.spyOn(Date, 'now').mockReturnValue(binding.expiresAtMs - 1);
    const update = Rows.collection.updateOne.bind(Rows.collection);
    jest.spyOn(Rows.collection, 'updateOne').mockImplementationOnce(async (...args) => {
      const result = await update(...args);
      clock.mockReturnValue(binding.expiresAtMs);
      return result;
    });
    expect(await as(() => subscriptions.takeManual(identity, binding, 2))).toBe('stale');
    expect((await row(sub.id))?.usage).toEqual({ hour: later(60), runs: 2 });
  });

  it('shares the cap with automatic admissions when both start a new hour', async () => {
    const { sub, identity, binding } = await granted();
    await as(() => subscriptions.take(sub.id, owner, 1, sub.revision, later(59)));
    jest.spyOn(Date, 'now').mockReturnValue(later(60).getTime());
    const results = await as(() =>
      Promise.all(
        Array.from({ length: 12 }, (_, i) =>
          i % 2 === 0
            ? subscriptions.takeManual(identity, binding, 5)
            : subscriptions.take(sub.id, owner, 5, sub.revision, later(60)),
        ),
      ),
    );
    expect(results.filter((result) => result === 'taken')).toHaveLength(5);
    expect(results.filter((result) => result === 'capped')).toHaveLength(7);
    expect((await row(sub.id))?.usage).toEqual({ hour: later(60), runs: 5 });
  });

  it('retries the increment if automatic admission rolls the hour forward between writes', async () => {
    const { sub, identity, binding } = await granted();
    await as(() => subscriptions.take(sub.id, owner, 1, sub.revision, later(-1)));
    jest.spyOn(Date, 'now').mockReturnValue(later(59).getTime());
    const update = Rows.collection.updateOne.bind(Rows.collection);
    jest.spyOn(Rows.collection, 'updateOne').mockImplementationOnce(async (...args) => {
      const result = await update(...args);
      expect(await as(() => subscriptions.take(sub.id, owner, 2, sub.revision, later(60)))).toBe(
        'taken',
      );
      return result;
    });
    expect(await as(() => subscriptions.takeManual(identity, binding, 2))).toBe('taken');
    expect((await row(sub.id))?.usage).toEqual({ hour: later(60), runs: 2 });
  });
});

describe('tally: the failure streak', () => {
  const failed = (key: string) => ({ key, failed: true });

  it('turns the subscription off once enough runs in a row fail, saying why', async () => {
    const { id, revision } = await made();
    expect(await as(() => subscriptions.tally(id, owner, failed('d1'), 3, later(1)))).toEqual({
      suspended: false,
    });
    await as(() => subscriptions.tally(id, owner, failed('d2'), 3, later(2)));
    expect(await as(() => subscriptions.tally(id, owner, failed('d3'), 3, later(3)))).toEqual({
      suspended: true,
    });
    const after = await as(() => subscriptions.get(id, owner));
    expect(after).toMatchObject({
      enabled: false,
      revision,
      suspended: { reason: 'failures', at: later(3).toISOString(), failures: 3 },
    });
  });

  it('starts the streak over on a run that succeeds', async () => {
    const { id } = await made();
    await as(() => subscriptions.tally(id, owner, failed('d1'), 2));
    await as(() => subscriptions.tally(id, owner, { key: 'd2', failed: false }, 2));
    expect(await as(() => subscriptions.tally(id, owner, failed('d3'), 2))).toEqual({
      suspended: false,
    });
    expect((await row(id))?.failures).toBe(1);
  });

  it('counts a run once, however often its count is replayed', async () => {
    const { id } = await made();
    for (let i = 0; i < 3; i++) await as(() => subscriptions.tally(id, owner, failed('d1'), 2));
    expect((await row(id))?.failures).toBe(1);
    expect((await row(id))?.enabled).toBe(true);
  });

  it('finishes a turning off that a crash left undone when the count is replayed', async () => {
    const { id } = await made();
    await as(() => subscriptions.tally(id, owner, failed('d1'), 2));
    // The second failure was counted, then the process stopped before turning it off.
    await runAsSystem(async () =>
      Rows.updateOne({ id }, { $set: { counted: ['d1', 'd2'], failures: 2 } }),
    );
    expect(await as(() => subscriptions.tally(id, owner, failed('d2'), 2, later(9)))).toEqual({
      suspended: true,
    });
    expect((await row(id))?.suspended?.failures).toBe(2);
  });

  it("counts an older run's replay neither into a newer streak nor against it", async () => {
    const { id } = await made();
    await as(() => subscriptions.tally(id, owner, failed('a'), 5));
    await as(() => subscriptions.tally(id, owner, failed('b'), 5));
    await as(() => subscriptions.tally(id, owner, failed('a'), 5));
    expect((await row(id))?.failures).toBe(2);
    await as(() => subscriptions.tally(id, owner, { key: 'c', failed: false }, 5));
    await as(() => subscriptions.tally(id, owner, failed('d'), 5));
    await as(() => subscriptions.tally(id, owner, { key: 'c', failed: false }, 5));
    expect((await row(id))?.failures).toBe(1);
  });

  it('remembers a bounded number of counted runs', async () => {
    const { id } = await made();
    for (let i = 0; i < 60; i++) {
      await as(() => subscriptions.tally(id, owner, { key: `k${i}`, failed: false }, 5));
    }
    const counted = (await row(id))?.counted ?? [];
    expect(counted).toHaveLength(50);
    expect(counted[counted.length - 1]).toBe('k59');
  });

  it('counts nothing for a run of a revision the owner has since moved past', async () => {
    const { id } = await made();
    await as(() => subscriptions.update(id, owner, { enabled: false }));
    await as(() => subscriptions.update(id, owner, { enabled: true }));
    expect(
      await as(() => subscriptions.tally(id, owner, { key: 'old', failed: true, revision: 0 }, 1)),
    ).toEqual({ suspended: false });
    expect(await row(id)).toMatchObject({ enabled: true });
    expect((await row(id))?.failures).toBeUndefined();
    expect(
      await as(() => subscriptions.tally(id, owner, { key: 'new', failed: true, revision: 2 }, 1)),
    ).toEqual({ suspended: true });
  });

  it('turns a subscription off once, not again on a later failure', async () => {
    const { id } = await made();
    await as(() => subscriptions.tally(id, owner, failed('d1'), 1, later(1)));
    expect(await as(() => subscriptions.tally(id, owner, failed('d2'), 1, later(2)))).toEqual({
      suspended: false,
    });
    expect((await row(id))?.suspended?.at).toEqual(later(1));
  });

  it('never turns it off with a threshold of 0', async () => {
    const { id } = await made();
    for (let i = 0; i < 5; i++) await as(() => subscriptions.tally(id, owner, failed(`d${i}`), 0));
    expect((await row(id))?.enabled).toBe(true);
    expect((await row(id))?.failures).toBe(5);
  });

  it("counts nothing on another owner's subscription", async () => {
    const { id } = await made();
    expect(await as(() => subscriptions.tally(id, other, failed('d1'), 1))).toEqual({
      suspended: false,
    });
    expect(await row(id)).toMatchObject({ enabled: true });
    expect((await row(id))?.failures).toBeUndefined();
  });

  it('keeps the grant a subscription holds when it turns it off', async () => {
    const { id } = await made();
    const grant = { scheduleRevision: 0 };
    await runAsSystem(async () => Rows.updateOne({ id }, { $set: { grant } }, { strict: false }));
    await as(() => subscriptions.tally(id, owner, failed('d1'), 1));
    expect((await row(id))?.grant).toEqual(grant);
    expect((await row(id))?.revision).toBe(0);
  });
});

describe('turning a suspended subscription back on', () => {
  it('clears the suspension and starts the streak over', async () => {
    const { id } = await made();
    await as(() => subscriptions.tally(id, owner, { key: 'd1', failed: true }, 1));
    const result = await as(() => subscriptions.update(id, owner, { enabled: true }));
    expect(result.ok && result.value).toMatchObject({ enabled: true, revision: 1 });
    expect(result.ok && result.value).not.toHaveProperty('suspended');
    const stored = await row(id);
    expect(stored?.suspended).toBeUndefined();
    expect(stored?.failures).toBeUndefined();
  });

  it('carries the grant along, as any turning on does', async () => {
    const { id } = await made();
    await runAsSystem(async () =>
      Rows.updateOne({ id }, { $set: { grant: { scheduleRevision: 0 } } }, { strict: false }),
    );
    await as(() => subscriptions.tally(id, owner, { key: 'd1', failed: true }, 1));
    await as(() => subscriptions.update(id, owner, { enabled: true }));
    expect((await row(id))?.grant).toEqual({ scheduleRevision: 1 });
  });

  it('leaves a suspension in place on any other edit', async () => {
    const { id } = await made();
    await as(() => subscriptions.tally(id, owner, { key: 'd1', failed: true }, 1));
    await as(() => subscriptions.update(id, owner, { prompt: 'Read it again.' }));
    expect((await row(id))?.suspended?.reason).toBe('failures');
  });
});

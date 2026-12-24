import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { Model } from 'mongoose';
import type { EventLogDecision, EventLogDraft, EventLogs } from './eventLog';
import type { EventLogRecord } from '~/models/eventLog';
import { _resetStrictCache } from '~/models/plugins/tenantIsolation';
import { runAsSystem, tenantStorage } from '~/config/tenantContext';
import { createEventLogs } from './eventLog';
import { createModels } from '~/models';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

const DB_SETUP_TIMEOUT_MS = 60_000;
const DAY = 24 * 60 * 60 * 1000;
const TENANT_A = 'tenant-a';
const TENANT_B = 'tenant-b';
const owner = new mongoose.Types.ObjectId().toString();
const other = new mongoose.Types.ObjectId().toString();
const NOW = new Date('2026-12-01T12:00:00.000Z');

let server: MongoMemoryServer;
let Rows: Model<EventLogRecord>;
let log: EventLogs;

const stored = (): Promise<EventLogRecord[]> =>
  runAsSystem(async () => Rows.find({}).sort({ at: 1 }).lean<EventLogRecord[]>());

const draft = (overrides: Partial<EventLogDraft> = {}): EventLogDraft => ({
  key: 'evl_1',
  pair: `pair_${overrides.key ?? 'evl_1'}`,
  user: owner,
  tenantId: TENANT_A,
  subscription: 'sub_1',
  agentId: 'agent_1',
  connection: 'conn_1',
  type: 'github.pull_request_review.submitted',
  item: 'github:pr:101#7',
  label: 'acme/widgets#7',
  url: 'https://github.com/acme/widgets/pull/7',
  actor: 'octocat',
  occurredAt: NOW,
  at: NOW,
  expiresAt: new Date(NOW.getTime() + 30 * DAY),
  ...overrides,
});

const pending = (overrides: Partial<EventLogDraft> = {}, mode: 'start' | 'continue' = 'start') =>
  ({ ...draft(overrides), outcome: 'pending', mode }) as EventLogDecision;
const skipped = (reason: string, overrides: Partial<EventLogDraft> = {}, rule?: number) =>
  ({
    ...draft(overrides),
    outcome: 'skipped',
    reason,
    ...(rule != null && { rule }),
  }) as EventLogDecision;

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
  createModels(mongoose);
  Rows = mongoose.models.AgentEventLog as Model<EventLogRecord>;
  await Rows.syncIndexes();
  log = createEventLogs(mongoose);
}, DB_SETUP_TIMEOUT_MS);

afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});

beforeEach(async () => {
  await runAsSystem(async () => Rows.deleteMany({}));
});

describe('decide', () => {
  it('writes every decision of a delivery, outside any tenant scope', async () => {
    const handled = await log.decide([
      pending({ key: 'evl_a' }),
      skipped('repository', { key: 'evl_b' }),
      skipped('condition', { key: 'evl_c' }, 2),
    ]);
    expect(handled.size).toBe(0);
    const rows = await stored();
    expect(
      rows.map(({ key, outcome, mode, reason, rule }) => ({ key, outcome, mode, reason, rule })),
    ).toEqual(
      expect.arrayContaining([
        { key: 'evl_a', outcome: 'pending', mode: 'start', reason: undefined, rule: undefined },
        {
          key: 'evl_b',
          outcome: 'skipped',
          mode: undefined,
          reason: 'repository',
          rule: undefined,
        },
        { key: 'evl_c', outcome: 'skipped', mode: undefined, reason: 'condition', rule: 2 },
      ]),
    );
    expect(rows.every((row) => row.tenantId === TENANT_A)).toBe(true);
  });

  it('answers an event already queued as handled, however it is routed now, and leaves it be', async () => {
    await log.decide([pending({ key: 'evl_a' }, 'continue')]);
    await log.settle([{ key: 'evl_a', outcome: 'queued', delivery: 'dlv_1' }]);

    const handled = await log.decide([pending({ key: 'evl_a' }, 'start')]);
    expect([...handled]).toEqual(['evl_a']);
    const [row] = await stored();
    expect(row).toMatchObject({ outcome: 'queued', mode: 'continue', delivery: 'dlv_1' });

    // A skip decided later does not overwrite it either.
    expect([...(await log.decide([skipped('off', { key: 'evl_a' })]))]).toEqual(['evl_a']);
    expect((await stored())[0]).toMatchObject({ outcome: 'queued' });
  });

  it('claims again an event that was only skipped, pending or failed before', async () => {
    await log.decide([skipped('off', { key: 'evl_a' }), pending({ key: 'evl_b' })]);
    await log.decide([pending({ key: 'evl_c' })]);
    await log.settle([{ key: 'evl_c', outcome: 'failed', reason: 'unavailable' }]);

    const handled = await log.decide([
      pending({ key: 'evl_a' }),
      pending({ key: 'evl_b' }),
      pending({ key: 'evl_c' }),
    ]);
    expect(handled.size).toBe(0);
    const rows = await stored();
    expect(rows.map((row) => [row.key, row.outcome, row.reason ?? null])).toEqual(
      expect.arrayContaining([
        ['evl_a', 'pending', null],
        ['evl_b', 'pending', null],
        ['evl_c', 'pending', null],
      ]),
    );
  });

  it('decides and settles from ingress, which has no tenant, with tenant isolation strict', async () => {
    const original = process.env.TENANT_ISOLATION_STRICT;
    process.env.TENANT_ISOLATION_STRICT = 'true';
    _resetStrictCache();
    try {
      await log.decide([pending({ key: 'evl_a' }), pending({ key: 'evl_t', tenantId: null })]);
      await log.settle([{ key: 'evl_a', outcome: 'queued', delivery: 'dlv_a' }]);
      expect([...(await log.decide([pending({ key: 'evl_a' })]))]).toEqual(['evl_a']);
    } finally {
      if (original === undefined) delete process.env.TENANT_ISOLATION_STRICT;
      else process.env.TENANT_ISOLATION_STRICT = original;
      _resetStrictCache();
    }
    const rows = await stored();
    expect(rows.find((row) => row.key === 'evl_a')).toMatchObject({ outcome: 'queued' });
    expect(rows.find((row) => row.key === 'evl_t')?.tenantId).toBeUndefined();
  });

  it('writes nothing for no decision', async () => {
    expect((await log.decide([])).size).toBe(0);
    expect(await stored()).toHaveLength(0);
  });

  it('keeps no field longer than the schema allows', async () => {
    await log.decide([pending({ key: 'evl_a', label: 'x'.repeat(400), url: 'y'.repeat(3000) })]);
    const [row] = await stored();
    expect(row.label).toHaveLength(256);
    expect(row.url).toHaveLength(2048);
  });
});

describe('one event for one subscription, routed two ways', () => {
  const PAIR = 'pair_review';

  it('does not start a chat for an event that already continued one', async () => {
    await log.decide([pending({ key: 'evl_watch_a', pair: PAIR }, 'continue')]);
    await log.settle([{ key: 'evl_watch_a', outcome: 'queued', delivery: 'dlv_a' }]);
    const handled = await log.decide([pending({ key: PAIR, pair: PAIR }, 'start')]);
    expect([...handled]).toEqual([PAIR]);
    expect((await stored()).map((row) => row.key)).toEqual(['evl_watch_a']);
  });

  it('does not continue a chat with an event the subscription already started a chat for', async () => {
    await log.decide([pending({ key: PAIR, pair: PAIR }, 'start')]);
    await log.settle([{ key: PAIR, outcome: 'queued', delivery: 'dlv_s' }]);
    const handled = await log.decide([pending({ key: 'evl_watch_a', pair: PAIR }, 'continue')]);
    expect([...handled]).toEqual(['evl_watch_a']);
  });

  it('still continues a second chat after the first one took the event, under its own key', async () => {
    await log.decide([pending({ key: 'evl_watch_a', pair: PAIR }, 'continue')]);
    await log.settle([{ key: 'evl_watch_a', outcome: 'queued', delivery: 'dlv_a' }]);
    const handled = await log.decide([
      pending({ key: 'evl_watch_a', pair: PAIR }, 'continue'),
      pending({ key: 'evl_watch_b', pair: PAIR }, 'continue'),
    ]);
    expect([...handled]).toEqual(['evl_watch_a']);
    expect((await stored()).find((row) => row.key === 'evl_watch_b')).toMatchObject({
      outcome: 'pending',
    });
  });
});

describe('settle', () => {
  it('lets the queued run win over a replay or failure that settled first', async () => {
    await log.decide([pending({ key: 'evl_a' }), pending({ key: 'evl_b' })]);
    await log.settle([
      { key: 'evl_a', outcome: 'duplicate' },
      { key: 'evl_b', outcome: 'failed', reason: 'unavailable' },
    ]);
    await log.settle([
      { key: 'evl_a', outcome: 'queued', delivery: 'dlv_a' },
      { key: 'evl_b', outcome: 'queued', delivery: 'dlv_b' },
    ]);
    const rows = await stored();
    expect(rows.find((row) => row.key === 'evl_a')).toMatchObject({
      outcome: 'queued',
      delivery: 'dlv_a',
    });
    expect(rows.find((row) => row.key === 'evl_b')).toMatchObject({
      outcome: 'queued',
      delivery: 'dlv_b',
    });
    expect(rows.find((row) => row.key === 'evl_b')?.reason).toBeUndefined();
    // A later failure does not undo what was queued.
    await log.settle([{ key: 'evl_a', outcome: 'failed', reason: 'unavailable' }]);
    expect((await stored()).find((row) => row.key === 'evl_a')).toMatchObject({
      outcome: 'queued',
    });
  });

  it('settles a replay or a failure only on an entry still pending', async () => {
    await log.decide([pending({ key: 'evl_a' }), skipped('bot', { key: 'evl_b' })]);
    await log.settle([
      { key: 'evl_a', outcome: 'queued', delivery: 'dlv_a' },
      { key: 'evl_b', outcome: 'failed', reason: 'unavailable' },
    ]);
    const rows = await stored();
    expect(rows.find((row) => row.key === 'evl_a')).toMatchObject({
      outcome: 'queued',
      delivery: 'dlv_a',
    });
    expect(rows.find((row) => row.key === 'evl_b')).toMatchObject({ outcome: 'skipped' });
    expect(rows.find((row) => row.key === 'evl_b')?.delivery).toBeUndefined();
  });

  it('settles an event turned away before it was queued, but not one queued meanwhile', async () => {
    await log.decide([pending({ key: 'evl_a' }), pending({ key: 'evl_b' })]);
    await log.settle([{ key: 'evl_b', outcome: 'queued', delivery: 'dlv_b' }]);
    await log.settle([
      { key: 'evl_a', outcome: 'skipped', reason: 'queue_full' },
      { key: 'evl_b', outcome: 'skipped', reason: 'queue_full' },
    ]);
    const rows = await stored();
    expect(rows.find((row) => row.key === 'evl_a')).toMatchObject({
      outcome: 'skipped',
      reason: 'queue_full',
    });
    expect(rows.find((row) => row.key === 'evl_b')).toMatchObject({ outcome: 'queued' });
  });
});

describe('list', () => {
  const seed = async () => {
    const decisions = Array.from({ length: 5 }, (_, i) =>
      pending({ key: `evl_${i}`, at: new Date(NOW.getTime() + i * 1000) }),
    );
    decisions.push(pending({ key: 'evl_other', user: other }));
    decisions.push(pending({ key: 'evl_sub2', subscription: 'sub_2' }));
    decisions.push(pending({ key: 'evl_b', tenantId: TENANT_B }));
    await log.decide(decisions);
  };

  it("reads one owner's entries of one subscription, the latest first, page by page", async () => {
    await seed();
    const first = await tenantStorage.run({ tenantId: TENANT_A }, () =>
      log.list({ subscription: 'sub_1', owner }, { limit: 3 }),
    );
    expect(first.map((entry) => entry.key)).toEqual(['evl_4', 'evl_3', 'evl_2']);
    expect(first[0].user).toBe(owner);
    const second = await tenantStorage.run({ tenantId: TENANT_A }, () =>
      log.list(
        { subscription: 'sub_1', owner },
        { before: { at: first[2].at, key: first[2].key }, limit: 3 },
      ),
    );
    expect(second.map((entry) => entry.key)).toEqual(['evl_1', 'evl_0']);
  });

  it('pages through entries that share one time without skipping or repeating any', async () => {
    await log.decide(
      Array.from({ length: 5 }, (_, i) => pending({ key: `evl_same_${i}`, at: NOW })),
    );
    const seen: string[] = [];
    let before: { at: Date; key: string } | undefined;
    for (let page = 0; page < 5; page++) {
      const listed = await tenantStorage.run({ tenantId: TENANT_A }, () =>
        log.list({ subscription: 'sub_1', owner }, { ...(before && { before }), limit: 2 }),
      );
      if (listed.length === 0) break;
      seen.push(...listed.map((entry) => entry.key));
      const last = listed[listed.length - 1];
      before = { at: last.at, key: last.key };
    }
    expect(seen).toHaveLength(5);
    expect(new Set(seen).size).toBe(5);
  });

  it('filters connections before applying the page limit', async () => {
    await seed();
    await log.decide([
      pending({ key: 'evl_hidden', connection: 'conn_hidden', at: new Date(NOW.getTime() + 6000) }),
    ]);

    await tenantStorage.run({ tenantId: TENANT_A }, async () => {
      const page = await log.list({ owner }, { limit: 1, connections: ['conn_1'] });
      expect(page.map(({ key }) => key)).toEqual(['evl_4']);
      expect(await log.list({ owner }, { limit: 1, connections: [] })).toEqual([]);
    });
  });

  it("never reads another tenant's entries", async () => {
    await seed();
    const listed = await tenantStorage.run({ tenantId: TENANT_B }, () =>
      log.list({ subscription: 'sub_1', owner }, { limit: 10 }),
    );
    expect(listed.map((entry) => entry.key)).toEqual(['evl_b']);
  });

  it("reads one owner's entries across their subscriptions, and nobody else's", async () => {
    await seed();
    const listed = await tenantStorage.run({ tenantId: TENANT_A }, () =>
      log.list({ owner }, { limit: 10 }),
    );
    const keys = listed.map((entry) => entry.key);
    expect(keys).toEqual(expect.arrayContaining(['evl_4', 'evl_0', 'evl_sub2']));
    expect(keys).not.toContain('evl_other');
    expect(keys).not.toContain('evl_b');
  });

  it("reads the whole tenant's entries for the tenant scope, and no other tenant's", async () => {
    await seed();
    const inA = await tenantStorage.run({ tenantId: TENANT_A }, () =>
      log.list({ tenant: true }, { limit: 20 }),
    );
    expect(inA.map((entry) => entry.key)).toEqual(
      expect.arrayContaining(['evl_other', 'evl_sub2', 'evl_0']),
    );
    expect(inA.map((entry) => entry.key)).not.toContain('evl_b');
    const inB = await tenantStorage.run({ tenantId: TENANT_B }, () =>
      log.list({ tenant: true }, { limit: 20 }),
    );
    expect(inB.map((entry) => entry.key)).toEqual(['evl_b']);
  });

  it('keeps a tenantless reader in the tenantless partition while it pages', async () => {
    await seed();
    await log.decide([pending({ key: 'evl_none', tenantId: null })]);
    const page = { before: { at: new Date(NOW.getTime() + DAY), key: 'evl_zzz' }, limit: 20 };
    const listed = await log.list({ tenant: true }, page);
    expect(listed.map((entry) => entry.key)).toEqual(['evl_none']);
  });

  it("reads every owner's entries for a reader that names none", async () => {
    await seed();
    const listed = await tenantStorage.run({ tenantId: TENANT_A }, () =>
      log.list({ subscription: 'sub_1' }, { limit: 10 }),
    );
    expect(listed.map((entry) => entry.key)).toContain('evl_other');
  });
});

describe('indexes', () => {
  it('expires an entry by its own time, and holds one entry per key', async () => {
    const indexes = await Rows.collection.indexes();
    expect(indexes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: { expiresAt: 1 }, expireAfterSeconds: 0 }),
        expect.objectContaining({ key: { key: 1 }, unique: true }),
        expect.objectContaining({ key: { subscription: 1, at: -1, key: -1 } }),
        expect.objectContaining({ key: { user: 1, at: -1, key: -1 } }),
        expect.objectContaining({ key: { tenantId: 1, at: -1, key: -1 } }),
        expect.objectContaining({ key: { pair: 1 } }),
      ]),
    );
  });
});

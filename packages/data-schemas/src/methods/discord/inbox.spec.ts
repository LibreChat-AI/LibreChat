import mongoose from 'mongoose';
import { randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { discordChannelConfigSchema } from 'librechat-data-provider';
import { MongoMemoryReplSet, MongoMemoryServer } from 'mongodb-memory-server';
import { createDiscordInboxModel } from '~/models/discord/inbox';
import { configureDiscordClock, readServerTime } from './clock';
import { tenantStorage } from '~/config/tenantContext';
import { createDiscordEffectStorage } from './effects';
import { hideClashingFields } from '../test-helpers';
import { createDiscordInboxStorage } from './inbox';
import { createDiscordBuckets } from './buckets';
import logger from '~/config/winston';
import * as clock from './clock';

describe.each(['standalone', 'replica set'])('Discord durable inbox on %s', (topology) => {
  const db = new mongoose.Mongoose();
  const routingKey = randomBytes(32);
  let mongo: MongoMemoryServer | MongoMemoryReplSet;
  const scope = <T>(run: () => Promise<T>, tenantId = 'inbox') =>
    tenantStorage.run({ tenantId }, run);
  const input = {
    applicationId: '123456789012345678',
    eventId: '123456789012345679',
    actorId: '123456789012345680',
    channelId: '123456789012345681',
    guildId: '123456789012345682',
    bodyHash: 'ab'.repeat(32),
    encryptedPayload: 'v3:' + 'cc'.repeat(16) + ':0123',
  };
  const make = (now: Date) => ({ ...input, expiresAt: new Date(+now + 60000) });
  /**
   * Holds the database clock at the start of the next minute. Reservation deadlines end with
   * that clock's minute: a turn during a test refuses the admission, or makes it retry after
   * claiming the recovery cooldown. MongoDB's own write stamps still precede the deadline.
   */
  const pinClock = () => {
    const now = new Date((Math.floor(Date.now() / 60_000) + 1) * 60_000);
    const sample = jest.spyOn(clock, 'readServerTime').mockResolvedValue(now);
    return { now, sample };
  };
  beforeAll(async () => {
    mongo =
      topology === 'standalone'
        ? await MongoMemoryServer.create()
        : await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    await db.connect(mongo.getUri(), { autoIndex: false });
  }, 60000);
  beforeEach(async () => {
    await createDiscordInboxModel(db).collection.deleteMany({});
  });
  afterAll(async () => {
    await db.disconnect();
    await mongo?.stop();
  });

  it('shares one read-only database clock sample across concurrent callers', async () => {
    const database = db.connection.db!;
    const request = database.command.bind(database);
    const offset = 60_000;
    const command = jest.spyOn(database, 'command').mockImplementation(async (...args) => {
      const response = await request(...args);
      return { ...response, localTime: new Date(+response.localTime + offset) };
    });
    const before = Date.now();
    const times = await Promise.all(Array.from({ length: 16 }, () => readServerTime(db)));
    const elapsed = jest.spyOn(performance, 'now');
    const tick = performance.now();
    elapsed.mockReturnValue(tick + 500);
    try {
      expect(+(await readServerTime(db)) - +times[0]).toBeGreaterThanOrEqual(499);
    } finally {
      elapsed.mockRestore();
    }
    times.push(await readServerTime(db));
    const after = Date.now();
    expect(
      times.every((time) => +time >= before + offset - 1000 && +time <= after + offset + 1000),
    ).toBe(true);
    expect(command.mock.calls.filter(([body]) => body.hello === 1)).toHaveLength(1);
    expect(await database.listCollections({ name: 'discordClocks' }).hasNext()).toBe(false);
    command.mockRestore();
    db.connection.getClient().emit('topologyClosed', new mongoose.mongo.TopologyClosedEvent());
    expect(+(await readServerTime(db))).toBeLessThan(before + offset);
  });

  it('uses the collection server clock when the handshake identifies a router', async () => {
    const database = db.connection.db!;
    db.connection.getClient().emit('topologyClosed', new mongoose.mongo.TopologyClosedEvent());
    const command = jest.spyOn(database, 'command').mockResolvedValue({
      isWritablePrimary: true,
      msg: 'isdbgrid',
      localTime: new Date(0),
    });
    // Exercise the unmodified shard stats stage on a real MongoDB server first.
    expect(+(await readServerTime(db))).toBeGreaterThan(Date.now() - 10_000);
    const shards = database.collection('clockTestShards');
    const original = mongoose.mongo.Collection.prototype.aggregate;
    const aggregate = jest.spyOn(mongoose.mongo.Collection.prototype, 'aggregate');
    const explain = jest.spyOn(mongoose.mongo.FindCursor.prototype, 'explain').mockResolvedValue({
      executionStats: {
        executionStages: {
          shards: [
            { shardName: 'a', executionStages: { nReturned: 0 } },
            { shardName: 'b', executionStages: { nReturned: 1 } },
          ],
        },
      },
    });
    // Simulate only the two shard-local stats rows. Mongo executes the selection pipeline.
    aggregate.mockImplementation((pipeline, options) =>
      original.call(shards, pipeline?.slice(1), options),
    );
    try {
      const first = { shard: 'a', localTime: new Date(5000) };
      const second = { shard: 'b', localTime: new Date(1000) };
      for (const rows of [
        [first, second],
        [second, first],
        [{ ...second, localTime: new Date(9000) }, first],
      ]) {
        await shards.deleteMany({});
        await shards.insertMany(rows);
        db.connection.getClient().emit('topologyClosed', new mongoose.mongo.TopologyClosedEvent());
        const owner = rows.find((row) => row.shard === 'b')!;
        expect(Math.abs(+(await readServerTime(db)) - +owner.localTime)).toBeLessThan(500);
      }
    } finally {
      explain.mockRestore();
      aggregate.mockRestore();
      command.mockRestore();
    }
  });

  it('can disable clock sample reuse through the deployment policy', async () => {
    const policy = discordChannelConfigSchema.parse({ inbox: { clockRefreshMs: 0 } });
    configureDiscordClock(db, async () => policy);
    db.connection.getClient().emit('topologyClosed', new mongoose.mongo.TopologyClosedEvent());
    const command = jest.spyOn(db.connection.db!, 'command');
    try {
      await readServerTime(db);
      await readServerTime(db);
      expect(command.mock.calls.filter(([body]) => body.hello === 1)).toHaveLength(2);
    } finally {
      configureDiscordClock(db, async () => discordChannelConfigSchema.parse({}));
      command.mockRestore();
    }
  });

  if (topology === 'standalone') {
    it('uses the legacy write only for an unauthorized shard clock read and warns once', async () => {
      const database = db.connection.db!;
      const command = jest.spyOn(database, 'command').mockResolvedValue({
        msg: 'isdbgrid',
        isWritablePrimary: true,
        localTime: new Date(0),
      });
      const cursor = jest.spyOn(mongoose.mongo.AggregationCursor.prototype, 'toArray');
      const warn = jest.spyOn(logger, 'warn');
      const invalidate = () =>
        db.connection.getClient().emit('topologyClosed', new mongoose.mongo.TopologyClosedEvent());
      try {
        invalidate();
        cursor.mockRejectedValueOnce(
          new mongoose.mongo.MongoServerError({ code: 91, errmsg: 'unavailable' }),
        );
        await expect(readServerTime(db)).rejects.toMatchObject({ code: 91 });
        const clocks = database.collection<{ _id: string; now: Date }>('discordClocks');
        expect(await clocks.findOne({ _id: 'clock' })).toBeNull();
        for (let call = 0; call < 2; call++) {
          invalidate();
          cursor.mockRejectedValueOnce(
            new mongoose.mongo.MongoServerError({ code: 13, errmsg: 'unauthorized' }),
          );
          const time = await readServerTime(db);
          const stored = await clocks.findOne({ _id: 'clock' });
          expect(stored?.now).toBeInstanceOf(Date);
          expect(Math.abs(+time - Number(stored?.now))).toBeLessThan(1000);
        }
        expect(
          warn.mock.calls.filter(([message]) =>
            String(message).includes('collStats on discordClocks'),
          ),
        ).toHaveLength(1);
      } finally {
        cursor.mockRestore();
        command.mockRestore();
        warn.mockRestore();
        invalidate();
      }
    });
  }

  it.each([
    ['', false],
    [' where the server names only the index', true],
  ])(
    'converges on one occurrence after concurrent delivery and a lost acknowledgement%s',
    async (_engine, hidden) => {
      const now = new Date();
      const item = make(now);
      const store = createDiscordInboxStorage(db, routingKey);
      const show = hidden ? hideClashingFields(db) : undefined;
      const results = await scope(() =>
        Promise.all([store.submit(item, now), store.submit(item, now)]),
      ).finally(show);
      expect(results).toContainEqual({ ok: true, duplicate: false });
      expect(results).toContainEqual({ ok: true, duplicate: true });
      const restarted = createDiscordInboxStorage(db, routingKey);
      await expect(
        scope(() =>
          restarted.submit({ ...item, encryptedPayload: 'v3:' + 'ee'.repeat(16) + ':dead' }, now),
        ),
      ).resolves.toEqual({ ok: true, duplicate: true });
      await expect(
        scope(() => restarted.submit({ ...item, bodyHash: '00'.repeat(32) }, now)),
      ).resolves.toEqual({ ok: false, code: 'event_conflict' });
      await expect(scope(() => restarted.submit(item, now), 'other')).resolves.toEqual({
        ok: false,
        code: 'event_conflict',
      });
      // After a key rotation the redelivery still matches under the retired routing key.
      const rotated = createDiscordInboxStorage(db, [randomBytes(32), routingKey]);
      await expect(scope(() => rotated.submit(item, now))).resolves.toEqual({
        ok: true,
        duplicate: true,
      });
      const forgotten = createDiscordInboxStorage(db, [randomBytes(32)]);
      await expect(scope(() => forgotten.submit(item, now))).resolves.toEqual({
        ok: false,
        code: 'event_conflict',
      });
      const rows = await createDiscordInboxModel(db).collection.find().toArray();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ state: 'queued', encryptedPayload: item.encryptedPayload });
      expect(JSON.stringify(rows)).not.toContain(item.actorId);
    },
  );

  it('keeps processing ordered and enforces the actor cap across overlapping routing keys', () =>
    scope(async () => {
      const now = new Date();
      const rotated = [randomBytes(32), routingKey];
      for (const [applicationId, limit] of [
        ['71831', 1],
        ['71832', 3],
      ] as const) {
        const policy = async () => ({ maxPendingPerActor: limit });
        const first = createDiscordInboxStorage(db, routingKey, policy);
        const second = createDiscordInboxStorage(db, rotated, policy);
        const effects = createDiscordEffectStorage(db);
        const item = { ...make(now), applicationId };
        expect((await first.submit({ ...item, eventId: '51' }, now)).ok).toBe(true);
        const running = await effects.claim(applicationId);
        if (!running) throw new Error('expected first claim');
        const result = await second.submit({ ...item, eventId: '52' }, now);
        if (limit === 1) expect(result).toEqual({ ok: false, code: 'capacity' });
        else {
          expect(result.ok).toBe(true);
          expect(await first.submit({ ...item, eventId: '52' }, now)).toMatchObject({
            ok: true,
            duplicate: true,
          });
          expect(await effects.claim(applicationId)).toBeNull();
        }
        expect(await effects.discard(running)).toBe(true);
        if (limit === 3) expect((await effects.claim(applicationId))?.eventId).toBe('52');
      }
    }));

  it('drains live pre-upgrade slots before selecting a new lane generation', () =>
    scope(async () => {
      const now = new Date();
      const applicationId = '71833';
      const original = createDiscordInboxStorage(db, routingKey);
      const rotated = createDiscordInboxStorage(db, [randomBytes(32), routingKey]);
      const effects = createDiscordEffectStorage(db);
      const item = { ...make(now), applicationId };
      expect((await original.submit({ ...item, eventId: '51' }, now)).ok).toBe(true);
      const current = await effects.claim(applicationId);
      if (!current) throw new Error('expected live legacy claim');
      await db.connection.db!.collection<{ _id: string }>('discordbuckets').deleteOne({
        _id: JSON.stringify(['inbox', applicationId]) + '/mode',
      });
      const next = { ...item, eventId: '52' };
      expect(await rotated.submit(next, now)).toEqual({ ok: false, code: 'busy' });
      expect(await effects.discard(current)).toBe(true);
      expect((await rotated.submit(next, now)).ok).toBe(true);
    }));

  it('keeps the original direct authority until settlement and replays its saved bytes', () =>
    scope(async () => {
      const now = new Date();
      const { encryptedPayload, ...common } = make(now);
      const store = createDiscordInboxStorage(db, routingKey);
      const original = 'ac'.repeat(32);
      const changed = 'bd'.repeat(32);
      const item = {
        ...common,
        applicationId: '73745',
        direct: true as const,
        directAuthority: original,
      };
      const admitted = await store.submit(item, now);
      if (!admitted.ok || !admitted.direct) throw new Error('expected direct admission');
      expect(await store.submit({ ...item, directAuthority: changed }, now)).toEqual({
        ok: false,
        code: 'event_conflict',
      });
      expect(
        await store.deferDirect(
          item.applicationId,
          item.eventId,
          admitted.direct,
          encryptedPayload,
          () => 0,
          changed,
        ),
      ).toBeNull();
      expect(
        await store.finishDirect(
          item.applicationId,
          item.eventId,
          admitted.direct,
          encryptedPayload,
          original,
        ),
      ).toMatchObject({ state: 'direct' });
      expect(await store.submit({ ...item, directAuthority: changed }, now)).toMatchObject({
        ok: true,
        duplicate: true,
        reply: encryptedPayload,
      });
    }));

  it('releases pending capacity on settlement while keeping the minute charge', async () => {
    const { now, sample } = pinClock();
    try {
      const item = { ...make(now), applicationId: '6071' };
      const limits = {
        maxPendingPerActor: 1,
        admissionsPerMinute: { application: 2, actor: 2, channel: 2 },
      };
      const store = createDiscordInboxStorage(db, routingKey, async () => limits);
      const submit = (eventId: string) => scope(() => store.submit({ ...item, eventId }, now));
      await expect(submit('11')).resolves.toEqual({ ok: true, duplicate: false });
      await expect(submit('11')).resolves.toEqual({ ok: true, duplicate: true });
      const rotated = createDiscordInboxStorage(
        db,
        [randomBytes(32), routingKey],
        async () => limits,
      );
      await expect(scope(() => rotated.submit({ ...item, eventId: '12' }, now))).resolves.toEqual({
        ok: false,
        code: 'capacity',
      });
      await expect(submit('12')).resolves.toEqual({ ok: false, code: 'capacity' });
      const effects = createDiscordEffectStorage(db);
      const claim = await scope(() => effects.claim(item.applicationId));
      expect(claim).toBeTruthy();
      await scope(() => effects.discard(claim!));
      await expect(submit('12')).resolves.toEqual({ ok: true, duplicate: false });
      await expect(submit('13')).resolves.toEqual({ ok: false, code: 'rate_limited' });
    } finally {
      sample.mockRestore();
    }
  });

  it('recovers saturated capacity when expired members outlive their inbox rows', async () => {
    const buckets = createDiscordBuckets(db);
    const { now, sample } = pinClock();
    const id = 'inbox-orphan-recovery';
    const quota = {
      id,
      limit: 1,
      deadline: new Date(+now + 30_000),
      expires: new Date(+now + 60_000),
    };
    try {
      await scope(async () => {
        expect(await buckets.reserve(quota, 'original')).toBe(true);
        await db.connection
          .db!.collection<{
            _id: string;
            earliest: Date;
            members: Record<string, Date>;
          }>('discordbuckets')
          .updateOne({ _id: id }, { $set: { earliest: now, 'members.original': now } });
        expect(await buckets.reserve(quota, 'replacement')).toBe(true);
        await buckets.release([id], 'original');
        expect(await buckets.reserve(quota, 'another')).toBe(false);
        await buckets.release([id], 'replacement');
        expect(await buckets.reserve(quota, 'another')).toBe(true);
      });
    } finally {
      sample.mockRestore();
    }
  });

  it('delivers a saved direct response to a legacy gateway at the minute limit', async () => {
    const { now, sample } = pinClock();
    try {
      const item = { ...make(now), applicationId: '6089' };
      const limits = {
        maxPendingPerActor: 1,
        admissionsPerMinute: { application: 1, actor: 1, channel: 1 },
      };
      const store = createDiscordInboxStorage(db, routingKey, async () => limits);
      const { encryptedPayload, ...body } = item;
      const saved = 'v3:' + 'ee'.repeat(16) + ':dead';
      await scope(async () => {
        const first = await store.submit({ ...body, direct: true }, now);
        if (!first.ok || !first.direct) throw new Error('Expected direct admission');
        expect(
          await store.finishDirect(item.applicationId, item.eventId, first.direct, saved),
        ).toEqual({
          state: 'direct',
          reply: saved,
        });
        /** The delivery that finds the other one still being admitted waits for it a moment, then
         * answers `busy`, and the gateway sends it again. */
        const deliver = async () => {
          let outcome = await store.submit(item, now, true);
          while (!outcome.ok && outcome.code === 'busy')
            outcome = await store.submit(item, now, true);
          return outcome;
        };
        const retries = await Promise.all([deliver(), deliver()]);
        expect(retries).toContainEqual({ ok: true, duplicate: false });
        expect(retries).toContainEqual({ ok: true, duplicate: true });
        const effects = createDiscordEffectStorage(db);
        const claim = await effects.claim(item.applicationId);
        expect(claim).toMatchObject({ stage: 'reply', encryptedPayload, encryptedReply: saved });
        expect(await effects.finish(claim!)).toBe(true);
        expect(await effects.claim(item.applicationId)).toBeNull();
        expect(await store.submit({ ...item, eventId: '24' }, now)).toEqual({
          ok: false,
          code: 'rate_limited',
        });
      });
    } finally {
      sample.mockRestore();
    }
  });

  it.each([false, true])(
    'releases a crashed direct execution lease with rate buckets %s',
    async (rates) => {
      const { now } = pinClock();
      const item = { ...make(now), applicationId: rates ? '6097' : '6098' };
      const limits = {
        maxPendingPerActor: 1,
        ...(rates && { admissionsPerMinute: { application: 5, actor: 5, channel: 5 } }),
      };
      const store = createDiscordInboxStorage(db, routingKey, async () => limits);
      const { encryptedPayload: _unused, ...direct } = item;
      await scope(async () => {
        const first = await store.submit({ ...direct, direct: true }, now);
        if (!first.ok || !first.direct) throw new Error('Expected direct admission');
        await createDiscordInboxModel(db).updateOne(
          { applicationId: item.applicationId, eventId: item.eventId },
          { $set: { leaseUntil: new Date(+now - 1000) } },
        );
        expect(await store.submit({ ...item, eventId: '23' }, now)).toEqual({
          ok: true,
          duplicate: false,
        });
        expect(
          await store.finishDirect(
            item.applicationId,
            item.eventId,
            first.direct,
            'v3:' + 'ee'.repeat(16) + ':dead',
          ),
        ).toBeNull();
      });
    },
  );

  it('defers a retried direct event after its original API execution lease expires', async () => {
    const now = new Date();
    const item = { ...make(now), applicationId: '973145002918' };
    const { encryptedPayload, ...body } = item;
    const store = createDiscordInboxStorage(db, routingKey);
    await scope(async () => {
      const first = await store.submit({ ...body, direct: true }, now);
      if (!first.ok || !first.direct) throw new Error('Expected direct admission');
      await createDiscordInboxModel(db).updateOne(
        { applicationId: item.applicationId, eventId: item.eventId },
        { $set: { leaseUntil: new Date(+now - 1000) } },
      );
      expect(await store.submit({ ...body, direct: true }, now)).toMatchObject({
        ok: true,
        duplicate: true,
      });
      expect(
        await store.deferDirect(
          item.applicationId,
          item.eventId,
          first.direct,
          encryptedPayload,
          () => 0,
        ),
      ).toEqual({ state: 'queued' });
      const job = await createDiscordEffectStorage(db).claim(item.applicationId);
      expect(job).toMatchObject({ eventId: item.eventId, stage: 'processing', encryptedPayload });
    });
  });

  it('reclaims a terminal reservation left by a crashed worker before admitting new work', async () => {
    const { now } = pinClock();
    const item = { ...make(now), applicationId: '6074' };
    const store = createDiscordInboxStorage(db, routingKey, async () => ({
      maxPendingPerApplication: 1,
      admissionsPerMinute: { application: 10, actor: 10, channel: 10 },
    }));
    expect(await scope(() => store.submit(item, now))).toEqual({ ok: true, duplicate: false });
    await db.connection
      .collection('discordinboxes')
      .updateOne(
        { applicationId: item.applicationId, eventId: item.eventId },
        { $set: { state: 'expired' }, $unset: { encryptedPayload: '' } },
      );
    expect(await scope(() => store.submit({ ...item, eventId: '23' }, now))).toEqual({
      ok: true,
      duplicate: false,
    });
  });

  it('admits one contender and prevents a second rate store from reopening its budget', async () => {
    const now = new Date();
    const item = { ...make(now), applicationId: '6110' };
    const limits = {
      maxPendingPerApplication: 2,
      maxPendingPerChannel: 1,
      maxPendingPerActor: 1,
      admissionsPerMinute: { application: 2, actor: 2, channel: 2 },
    };
    const store = createDiscordInboxStorage(db, routingKey, async () => limits);
    const redis = { backend: 'redis' as const, reserve: jest.fn(), release: jest.fn() };
    const other = createDiscordInboxStorage(db, routingKey, async () => limits, redis);
    await scope(async () => {
      const pairs = await Promise.all([
        store.submit(item, now),
        store.submit({ ...item, eventId: '71' }, now),
      ]);
      expect(pairs.filter((result) => result.ok)).toHaveLength(1);
      expect(await other.submit({ ...item, eventId: '72' }, now)).toEqual({
        ok: false,
        code: 'busy',
      });
      expect(redis.reserve).not.toHaveBeenCalled();
    });
  });

  it('allows only one quota mode to admit simultaneous writers', async () => {
    const now = new Date();
    const item = { ...make(now), applicationId: '6072' };
    const limits = { maxPendingPerApplication: 1 };
    const slots = createDiscordInboxStorage(db, routingKey, async () => limits);
    const buckets = createDiscordInboxStorage(db, routingKey, async () => ({
      ...limits,
      admissionsPerMinute: { application: 2, actor: 2, channel: 2 },
    }));
    const outcomes = await scope(() =>
      Promise.all([slots.submit(item, now), buckets.submit({ ...item, eventId: '22' }, now)]),
    );
    expect(outcomes).toContainEqual({ ok: true, duplicate: false });
    expect(outcomes).toContainEqual({ ok: false, code: 'busy' });
  });

  it('isolates actor and channel limits and respects a live capacity reduction', async () => {
    const now = new Date();
    const item = make(now);
    let applicationLimit = 5;
    const store = createDiscordInboxStorage(db, routingKey, async () => ({
      maxPendingPerApplication: applicationLimit,
      maxPendingPerActor: 1,
      maxPendingPerChannel: 1,
    }));
    const independent = {
      ...item,
      actorId: '606',
      channelId: '707',
      eventId: '808',
    };
    await expect(scope(() => store.submit(item, now))).resolves.toEqual({
      ok: true,
      duplicate: false,
    });
    await expect(
      scope(() => store.submit({ ...independent, actorId: item.actorId }, now)),
    ).resolves.toEqual({ ok: false, code: 'capacity' });
    await expect(
      scope(() => store.submit({ ...independent, channelId: item.channelId }, now)),
    ).resolves.toEqual({ ok: false, code: 'capacity' });
    await expect(scope(() => store.submit(independent, now))).resolves.toEqual({
      ok: true,
      duplicate: false,
    });
    applicationLimit = 1;
    await expect(
      scope(() =>
        store.submit({ ...item, actorId: '909', channelId: '1010', eventId: '1111' }, now),
      ),
    ).resolves.toEqual({ ok: false, code: 'capacity' });
  });

  it('accepts a burst within all three quotas and rejects plaintext before persistence', async () => {
    const now = new Date();
    const item = make(now);
    // One member sends every submission here, so the per-member quota is raised above its default.
    const store = createDiscordInboxStorage(db, routingKey, async () => ({
      maxPendingPerActor: 20,
    }));
    const sealed = ['v4', 'k'.repeat(11), 'n'.repeat(16), 't'.repeat(22), 'c2VhbGVk'].join(':');
    for (const encryptedPayload of [
      'private-token',
      'v4:short',
      sealed.slice(0, -9),
      'v5:' + sealed,
    ])
      await expect(scope(() => store.submit({ ...item, encryptedPayload }, now))).rejects.toThrow();
    await expect(
      scope(() =>
        store.submit({ ...item, eventId: '123456789012345999', encryptedPayload: sealed }, now),
      ),
    ).resolves.toEqual({ ok: true, duplicate: false });
    const results = await scope(() =>
      Promise.all(
        Array.from({ length: 12 }, (_, i) =>
          store.submit({ ...item, eventId: String(BigInt(item.eventId) + BigInt(i)) }, now),
        ),
      ),
    );
    expect(results).toEqual(Array.from({ length: 12 }, () => ({ ok: true, duplicate: false })));
  });

  it.each(['maxPendingPerApplication', 'maxPendingPerActor', 'maxPendingPerChannel'] as const)(
    'enforces %s under concurrent delivery and reclaims expired slots',
    async (limit) => {
      const now = new Date();
      const item = make(now);
      const store = createDiscordInboxStorage(db, routingKey, async () => ({ [limit]: 1 }));
      const second = { ...item, eventId: '123456789012345683' };
      const results = await scope(() =>
        Promise.all([store.submit(item, now), store.submit(second, now)]),
      );
      expect(results).toContainEqual({ ok: true, duplicate: false });
      expect(results).toContainEqual({ ok: false, code: 'capacity' });
      await createDiscordInboxModel(db).collection.updateOne(
        { applicationId: item.applicationId, applicationSlot: { $exists: true } },
        { $set: { expiresAt: new Date(now.getTime() - 1000) } },
      );
      await expect(
        scope(() => store.submit({ ...make(now), eventId: '123456789012345684' }, now)),
      ).resolves.toEqual({ ok: true, duplicate: false });
      const row = await createDiscordInboxModel(db).collection.findOne({ state: 'expired' });
      expect(row).toBeTruthy();
      expect(row).not.toHaveProperty('encryptedPayload');
      expect(row).not.toHaveProperty('actorKey');
      expect(row).not.toHaveProperty('applicationSlot');
    },
  );

  it('retries duplicate event lookups until majority-visible and returns busy when visibility lags past the retry budget', async () => {
    const now = new Date();
    const item = make(now);
    const store = createDiscordInboxStorage(db, routingKey);
    await expect(scope(() => store.submit(item, now))).resolves.toEqual({
      ok: true,
      duplicate: false,
    });

    const model = createDiscordInboxModel(db);
    const originalFindOne = model.findOne.bind(model);
    interface HiddenQuery {
      select: () => HiddenQuery;
      readConcern: (level: string) => HiddenQuery;
      read: () => HiddenQuery;
      lean: () => Promise<null> & { exec: () => Promise<null> };
    }
    const readConcerns: string[] = [];
    const hiddenQuery = (): ReturnType<typeof model.findOne> => {
      const chain: HiddenQuery = {
        select: () => chain,
        readConcern: (level: string) => {
          readConcerns.push(level);
          return chain;
        },
        read: () => chain,
        lean: () => Object.assign(Promise.resolve(null), { exec: async () => null }),
      };
      return chain as unknown as ReturnType<typeof model.findOne>;
    };

    // Hide initial lookup plus the first collision retry, then expose the committed row.
    let remainingHidden = 3;
    const spy = jest.spyOn(model, 'findOne').mockImplementation((...args) => {
      if (
        args[0] &&
        'eventId' in args[0] &&
        args[0].eventId === item.eventId &&
        remainingHidden > 0
      ) {
        remainingHidden--;
        return hiddenQuery();
      }
      return originalFindOne(...(args as Parameters<typeof model.findOne>));
    });
    try {
      await expect(scope(() => store.submit(item, now))).resolves.toEqual({
        ok: true,
        duplicate: true,
      });
      expect(readConcerns).toEqual(['majority', 'majority', 'majority']);

      // When the winning insert never becomes majority-visible within the retry budget, return busy.
      remainingHidden = Number.POSITIVE_INFINITY;
      await expect(scope(() => store.submit(item, now))).resolves.toEqual({
        ok: false,
        code: 'busy',
      });
    } finally {
      spy.mockRestore();
    }
  });

  it('resolves a lagging primary-visible duplicate instead of returning capacity when quota is 1', async () => {
    const now = new Date();
    const item = make(now);
    const store = createDiscordInboxStorage(db, routingKey, async () => ({
      maxPendingPerActor: 1,
    }));
    await expect(scope(() => store.submit(item, now))).resolves.toEqual({
      ok: true,
      duplicate: false,
    });

    const model = createDiscordInboxModel(db);
    const originalFindOne = model.findOne.bind(model);
    let remainingHidden = 3;
    const spy = jest.spyOn(model, 'findOne').mockImplementation((...args) => {
      const query = originalFindOne(...(args as Parameters<typeof model.findOne>));
      const originalReadConcern = query.readConcern.bind(query);
      query.readConcern = ((level: string) => {
        if (level === 'majority' && remainingHidden > 0) {
          remainingHidden--;
          const hidden = {
            select: () => hidden,
            readConcern: () => hidden,
            read: () => hidden,
            lean: () => Object.assign(Promise.resolve(null), { exec: async () => null }),
          };
          return hidden as unknown as typeof query;
        }
        return originalReadConcern(level);
      }) as typeof query.readConcern;
      return query;
    });
    try {
      await expect(scope(() => store.submit(item, now))).resolves.toEqual({
        ok: true,
        duplicate: true,
      });
      expect(remainingHidden).toBe(0);

      remainingHidden = Number.POSITIVE_INFINITY;
      await expect(scope(() => store.submit(item, now))).resolves.toEqual({
        ok: false,
        code: 'busy',
      });
      await expect(
        scope(() => store.submit({ ...item, eventId: '123456789012345699' }, now)),
      ).resolves.toEqual({ ok: false, code: 'capacity' });
    } finally {
      spy.mockRestore();
    }
  });
});

import mongoose from 'mongoose';
import { randomBytes } from 'node:crypto';
import { MongoMemoryReplSet, MongoMemoryServer } from 'mongodb-memory-server';
import { createDiscordAckMarker, createDiscordInboxStorage } from './inbox';
import { createDiscordInboxModel } from '~/models/discord/inbox';
import { createDiscordEffectStorage } from './effects';
import { tenantStorage } from '~/config/tenantContext';

describe.each(['standalone', 'replica set'])('ordered Discord effects on %s', (topology) => {
  const db = new mongoose.Mongoose();
  let mongo: MongoMemoryServer | MongoMemoryReplSet;
  const tenant = <T>(run: () => Promise<T>) => tenantStorage.run({ tenantId: 'effects' }, run);
  const applicationId = '123';
  const routingKey = randomBytes(32);
  const payload = 'v3:' + 'ab'.repeat(16) + ':cd';
  let inbox: ReturnType<typeof createDiscordInboxStorage>;
  let effects: ReturnType<typeof createDiscordEffectStorage>;
  const submit = async (
    eventId: string,
    actorId = '456',
    confirmation = false,
    now = new Date(),
  ) => {
    const result = await inbox.submit(
      {
        applicationId,
        eventId,
        actorId,
        channelId: '789',
        guildId: '321',
        confirmation,
        bodyHash: 'ab'.repeat(32),
        encryptedPayload: payload,
        expiresAt: new Date(+now + 60000),
      },
      now,
    );
    if (!result.ok) throw new Error(result.code);
  };
  beforeAll(async () => {
    mongo =
      topology === 'standalone'
        ? await MongoMemoryServer.create()
        : await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    await db.connect(mongo.getUri(), { autoIndex: false });
    inbox = createDiscordInboxStorage(db, routingKey);
    effects = createDiscordEffectStorage(db);
  }, 60000);
  beforeEach(async () => {
    await createDiscordInboxModel(db).collection.deleteMany({});
  });
  afterAll(async () => {
    await db.disconnect();
    await mongo?.stop();
  });

  it('releases an expired processing lane using MongoDB time when the worker clock is behind', () =>
    tenant(async () => {
      await submit('1');
      await submit('2');
      expect((await effects.claim(applicationId))?.eventId).toBe('1');
      const now = Date.now();
      await createDiscordInboxModel(db).collection.updateOne(
        { eventId: '1' },
        { $set: { expiresAt: new Date(now - 1000) } },
      );
      // Preserve the native Date prototype used by BSON to recognize dates from MongoDB.
      const nativeDate = global.Date;
      global.Date = new Proxy(nativeDate, {
        construct(target, args) {
          return Reflect.construct(target, args.length ? args : [now - 60_000]);
        },
      });
      try {
        expect((await effects.claim(applicationId))?.eventId).toBe('2');
      } finally {
        global.Date = nativeDate;
      }
    }));

  it('reclaims an expired bucket-backed processing lane with spare pending capacity', () =>
    tenant(async () => {
      const bucketApp = '94874';
      const queue = createDiscordInboxStorage(db, routingKey, async () => ({
        admissionsPerMinute: { application: 20, channel: 20, actor: 20 },
      }));
      for (const id of ['501', '502']) {
        const now = new Date();
        const result = await queue.submit(
          {
            applicationId: bucketApp,
            actorId: '456',
            guildId: '321',
            channelId: '789',
            eventId: id,
            bodyHash: 'ab'.repeat(32),
            encryptedPayload: payload,
            expiresAt: new Date(+now + 60_000),
          },
          now,
        );
        expect(result.ok).toBe(true);
        if (id === '501') {
          const first = await effects.claim(bucketApp);
          expect(first?.eventId).toBe(id);
          await createDiscordInboxModel(db).collection.updateOne(
            { applicationId: bucketApp, eventId: id },
            {
              $set: { leaseUntil: new Date(0), expiresAt: new Date(0) },
            },
          );
        }
      }
      expect((await effects.claim(bucketApp))?.eventId).toBe('502');
    }));

  it('releases confirmations on response finish or after the three-second window and leaves other actors available', () =>
    tenant(async () => {
      await submit('1', '456', true);
      expect(await effects.claim(applicationId)).toBeNull();
      await submit('2', '457');
      const status = await effects.claim(applicationId);
      expect(status?.eventId).toBe('2');
      const mark = createDiscordAckMarker(db);
      await mark(applicationId, '1');
      const confirmed = await effects.claim(applicationId);
      expect(confirmed?.eventId).toBe('1');
      if (!confirmed) throw new Error('confirmation missing');
      await effects.defer(confirmed, new Date(Date.now() + 60000));
      await mark(applicationId, '1');
      expect(await effects.claim(applicationId)).toBeNull();
      await submit('3', '458', true, new Date(Date.now() - 3001));
      expect((await effects.claim(applicationId))?.eventId).toBe('3');
    }));
  it('retains the lane head across backoff while a different actor makes progress', () =>
    tenant(async () => {
      await submit('1');
      await submit('2');
      await submit('3', '999');
      const first = await effects.claim(applicationId);
      if (!first) throw new Error('Expected first claim');
      expect(first.eventId).toBe('1');
      expect(await effects.defer(first, new Date(Date.now() + 30000))).toBe(true);
      const independent = await effects.claim(applicationId);
      expect(independent?.eventId).toBe('3');
      expect(await effects.claim(applicationId)).toBeNull();
      await createDiscordInboxModel(db).updateOne(
        { eventId: '1' },
        { $set: { availableAt: new Date(0) } },
      );
      const retry = await effects.claim(applicationId);
      if (!retry) throw new Error('Expected retry');
      expect(retry.eventId).toBe('1');
      expect(await effects.prepare(first, payload)).toBe(false);
      expect(await effects.prepare(retry, payload)).toBe(true);
      const claims = await Promise.all([
        effects.claim(applicationId),
        effects.claim(applicationId),
      ]);
      expect(claims.map((c) => c?.eventId).sort()).toEqual(['1', '2']);
    }));

  it('delivers an independent reply while an earlier prepared reply is backing off', () =>
    tenant(async () => {
      const limited = createDiscordEffectStorage(db, async () => ({ scanLimit: 1 }));
      await submit('1');
      await submit('2');
      const first = await limited.claim(applicationId);
      if (!first) throw new Error('Expected first effect');
      expect(await limited.prepare(first, payload)).toBe(true);
      const earlier = await limited.claim(applicationId);
      if (!earlier || earlier.eventId !== '1' || earlier.stage !== 'reply')
        throw new Error('Expected first reply');
      expect(await limited.defer(earlier, new Date(Date.now() + 30000))).toBe(true);
      const next = await limited.claim(applicationId);
      if (!next || next.eventId !== '2') throw new Error('Expected later effect');
      expect(await limited.prepare(next, payload)).toBe(true);
      const later = await limited.claim(applicationId);
      if (!later || later.stage !== 'reply' || later.eventId !== '2')
        throw new Error('Expected later reply');
      expect(await limited.finish(later)).toBe(true);
      expect(await limited.claim(applicationId)).toBeNull();
    }));

  it('skips delayed lanes before applying the scan limit and clears malformed claimed rows', () =>
    tenant(async () => {
      const limited = createDiscordEffectStorage(db, async () => ({ scanLimit: 1 }));
      await submit('1');
      await submit('2');
      const first = await limited.claim(applicationId);
      if (!first) throw new Error('Expected lane head');
      expect(await limited.defer(first, new Date(Date.now() + 30000))).toBe(true);
      await submit('3', '999');
      const model = createDiscordInboxModel(db);
      await model.updateOne({ eventId: '3' }, { $unset: { encryptedPayload: '' } });
      expect(await limited.claim(applicationId)).toBeNull();
      expect((await model.collection.findOne({ eventId: '3' }))?.state).toBe('expired');
      await submit('4', '888');
      expect((await limited.claim(applicationId))?.eventId).toBe('4');
    }));

  it('elects one worker, rejects expired leases and retains the prepared reply across recovery', () =>
    tenant(async () => {
      await submit('1');
      const claims = await Promise.all([
        effects.claim(applicationId),
        effects.claim(applicationId),
      ]);
      expect(claims.filter(Boolean)).toHaveLength(1);
      const first = claims.find((c) => c != null);
      if (!first) throw new Error('Expected first claim');
      const model = createDiscordInboxModel(db);
      const expire = () => model.updateOne({ eventId: '1' }, { $set: { leaseUntil: new Date(0) } });
      await expire();
      expect(await effects.prepare(first, payload)).toBe(false);
      const current = await effects.claim(applicationId);
      if (!current) throw new Error('Expected reclaimed work');
      expect(await effects.prepare(current, payload)).toBe(true);
      expect(await effects.prepare(current, payload)).toBe(false);
      const reply = await effects.claim(applicationId);
      if (!reply) throw new Error('Expected prepared reply');
      expect(reply).toMatchObject({ stage: 'reply', encryptedReply: payload });
      await expire();
      expect(await effects.finish(reply)).toBe(false);
      const resumed = await effects.claim(applicationId);
      if (!resumed) throw new Error('Expected resumed reply');
      expect(resumed.encryptedReply).toBe(reply.encryptedReply);
      expect(await effects.finish(resumed)).toBe(true);
      const row = await model.collection.findOne({ eventId: '1' });
      expect(row?.state).toBe('completed');
      for (const field of [
        'encryptedReply',
        'encryptedPayload',
        'leaseId',
        'applicationSlot',
        'actorKey',
      ])
        expect(row).not.toHaveProperty(field);
      expect(await effects.claim(applicationId)).toBeNull();
    }));

  it('does not expire a prepared reply on database time when an ingress host clock is ahead', () =>
    tenant(async () => {
      await submit('1');
      const claimed = await effects.claim(applicationId);
      if (!claimed) throw new Error('Expected initial claim');
      expect(await effects.prepare(claimed, payload)).toBe(true);
      const model = createDiscordInboxModel(db);
      await model.collection.updateOne(
        { eventId: '1' },
        { $set: { expiresAt: new Date(Date.now() + 30_000) } },
      );

      // Ingress host clock is 1 minute ahead of MongoDB, past event 1's expiresAt on the host clock.
      const skewedHostNow = new Date(Date.now() + 60_000);
      await expect(
        inbox.submit(
          {
            applicationId,
            eventId: '2',
            actorId: '999',
            channelId: '789',
            guildId: '321',
            bodyHash: 'ab'.repeat(32),
            encryptedPayload: payload,
            expiresAt: new Date(skewedHostNow.getTime() + 60_000),
          },
          skewedHostNow,
        ),
      ).resolves.toEqual({ ok: true, duplicate: false });

      const preserved = await model.collection.findOne({ eventId: '1' });
      expect(preserved?.state).toBe('reply');
      expect(preserved?.encryptedReply).toBe(payload);

      const delivered = await effects.claim(applicationId);
      expect(delivered).toMatchObject({ eventId: '1', stage: 'reply', encryptedReply: payload });

      // Once MongoDB's own clock passes expiresAt, admission cleanup expires the prepared reply.
      await model.collection.updateOne(
        { eventId: '1' },
        { $set: { expiresAt: new Date(Date.now() - 1000) } },
      );
      const now = new Date();
      await expect(
        inbox.submit(
          {
            applicationId,
            eventId: '3',
            actorId: '998',
            channelId: '789',
            guildId: '321',
            bodyHash: 'ab'.repeat(32),
            encryptedPayload: payload,
            expiresAt: new Date(now.getTime() + 60_000),
          },
          now,
        ),
      ).resolves.toEqual({ ok: true, duplicate: false });

      const expired = await model.collection.findOne({ eventId: '1' });
      expect(expired?.state).toBe('expired');
      expect(expired).not.toHaveProperty('encryptedReply');
      expect(expired).not.toHaveProperty('applicationSlot');
    }));
});

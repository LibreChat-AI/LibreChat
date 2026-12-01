import mongoose from 'mongoose';
import { randomBytes } from 'node:crypto';
import { MongoMemoryReplSet, MongoMemoryServer } from 'mongodb-memory-server';
import { createDiscordInboxModel } from '~/models/discord/inbox';
import { createDiscordEffectStorage } from './effects';
import { tenantStorage } from '~/config/tenantContext';
import { createDiscordInboxStorage } from './inbox';

describe.each(['standalone', 'replica set'])('ordered Discord effects on %s', (topology) => {
  const db = new mongoose.Mongoose();
  let mongo: MongoMemoryServer | MongoMemoryReplSet;
  const tenant = <T>(run: () => Promise<T>) => tenantStorage.run({ tenantId: 'effects' }, run);
  const applicationId = '123';
  const routingKey = randomBytes(32);
  const payload = 'v3:' + 'ab'.repeat(16) + ':cd';
  let inbox: ReturnType<typeof createDiscordInboxStorage>;
  let effects: ReturnType<typeof createDiscordEffectStorage>;
  const submit = async (eventId: string, actorId = '456') => {
    const now = new Date();
    const result = await inbox.submit(
      {
        applicationId,
        eventId,
        actorId,
        channelId: '789',
        guildId: '321',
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
});

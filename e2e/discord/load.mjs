import { randomBytes } from 'node:crypto';
import { strict as assert } from 'node:assert';
import { parseArgs } from 'node:util';
import { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';
import { pacing } from './pacing.mjs';
import { workers } from './workers.mjs';
import { recoverLease } from './recovery.mjs';
import { setTimeout as delay } from 'node:timers/promises';

const require = createRequire(new URL('../../packages/data-schemas/package.json', import.meta.url));
const mongoose = require('mongoose');
const { MongoMemoryServer, MongoMemoryReplSet } = require('mongodb-memory-server');
const {
  createDiscordInboxStorage,
  createDiscordEffectStorage,
  tenantStorage,
} = require('@librechat/data-schemas');

const { values } = parseArgs({
  options: { redisSocket: { type: 'string' }, replicaSet: { type: 'boolean', default: false } },
});

async function quota(uri) {
  const connections = [new mongoose.Mongoose(), new mongoose.Mongoose()];
  const tenantId = 'discord-stage2-load';
  const clients = [];
  let collisions = 0;
  let duplicateEvents = 0;
  const count = (error) => {
    if (error.code !== 11000) return;
    if (
      error.keyPattern?.eventId ||
      /applicationId_1_eventId_1/.test(error.errmsg ?? error.message ?? '')
    )
      duplicateEvents++;
    else collisions++;
  };
  try {
    await Promise.all(
      connections.map((db) =>
        db.connect(uri, {
          autoIndex: false,
          monitorCommands: true,
        }),
      ),
    );
    for (const db of connections) {
      const client = db.connection.getClient();
      client.on('commandSucceeded', ({ reply }) => {
        for (const error of reply.writeErrors ?? []) count(error);
      });
      client.on('commandFailed', ({ failure }) => {
        count(failure);
      });
    }
    const key = randomBytes(32);
    const policy = {
      maxPendingPerApplication: 16,
      maxPendingPerActor: 16,
      maxPendingPerChannel: 16,
      admissionsPerMinute: { application: 5000, actor: 5000, channel: 5000 },
    };
    const api = createRequire(new URL('../../packages/api/package.json', import.meta.url));
    const prefix = 'stage2:' + randomBytes(12).toString('hex') + ':';
    const stores = connections.map((db) => {
      let rates;
      if (values.redisSocket) {
        const Redis = api('ioredis');
        const options = { keyPrefix: prefix, maxRetriesPerRequest: 1 };
        const client = new Redis(values.redisSocket, options);
        clients.push(client);
        rates = api('@librechat/api').createDiscordRateStore(client);
      }
      return createDiscordInboxStorage(db, key, async () => policy, rates);
    });
    const effects = createDiscordEffectStorage(connections[0]);
    const applicationId = '101';
    const samples = 256;
    const concurrency = 32;
    let accepted = 0;
    let capacity = 0;
    let duplicateReplays = 0;
    let minuteResets = 0;
    let evictedRateKeys = 0;
    let highWater = 0;
    const start = performance.now();
    await tenantStorage.run({ tenantId }, async () => {
      for (let base = 0; base < samples; base += concurrency) {
        const batch = await Promise.all(
          Array.from({ length: concurrency }, (_, index) => {
            const now = new Date();
            return stores[index % stores.length].submit(
              {
                applicationId,
                eventId: String(1000 + base + index),
                actorId: '102',
                channelId: '103',
                guildId: '104',
                bodyHash: 'ab'.repeat(32),
                encryptedPayload: 'v3:' + 'cc'.repeat(16) + ':0123',
                expiresAt: new Date(+now + 60_000),
              },
              now,
            );
          }),
        );
        for (const result of batch) {
          if (result.ok && !result.duplicate) accepted++;
          else if (!result.ok && result.code === 'capacity') capacity++;
          else
            throw new Error(
              'Unexpected durable admission result: ' + (result.ok ? 'duplicate' : result.code),
            );
        }
        const queued = await connections[0].connection
          .collection('discordinboxes')
          .countDocuments({ tenantId, applicationId, state: 'queued' });
        highWater = Math.max(highWater, queued);
        assert.ok(highWater <= 16);
      }
      for (let i = 0; i < accepted; i++) {
        const claim = await effects.claim(applicationId);
        assert.ok(claim);
        assert.ok(await effects.discard(claim));
      }
      const now = new Date();
      const item = {
        applicationId: '202',
        eventId: '3001',
        actorId: '301',
        channelId: '302',
        guildId: '303',
        bodyHash: 'cd'.repeat(32),
        encryptedPayload: 'v3:' + 'cc'.repeat(16) + ':0123',
        expiresAt: new Date(+now + 120_000),
      };
      const replay = await Promise.all(
        Array.from({ length: 16 }, (_, i) => stores[i % 2].submit(item, now)),
      );
      assert.equal(replay.filter((r) => r.ok && !r.duplicate).length, 1);
      duplicateReplays = replay.filter((r) => r.ok && r.duplicate).length;
      assert.equal(duplicateReplays, 15);
      const admitted = await effects.claim(item.applicationId);
      assert.ok(admitted);
      assert.ok(await effects.discard(admitted));
      assert.equal(await effects.claim(item.applicationId), null);
      // A real minute boundary reopens rate capacity while in-flight capacity remains occupied.
      const limits = {
        maxPendingPerApplication: 1,
        admissionsPerMinute: { application: 1, actor: 1, channel: 1 },
      };
      const peers = connections.map((db, i) =>
        createDiscordInboxStorage(
          db,
          key,
          async () => limits,
          clients[i] && api('@librechat/api').createDiscordRateStore(clients[i]),
        ),
      );
      const fresh = { ...item, applicationId: '404', eventId: '405' };
      const submit = (peer, id) => peers[peer].submit({ ...fresh, eventId: id }, new Date());
      let time = Date.now();
      if (time % 60000 > 55000) await delay(60100 - (time % 60000));
      assert.equal((await submit(0, '405')).ok, true);
      if (clients.length) {
        const owner = await connections[0].connection
          .collection('discordinboxes')
          .findOne(
            { tenantId, applicationId: fresh.applicationId, eventId: '405' },
            { projection: { 'reservation.rates': 1 } },
          );
        assert.equal(owner?.reservation?.rates.length, 3);
        // Remove only this fixture's three synthetic keys in its dedicated random prefix.
        evictedRateKeys = await clients[0].del(
          ...owner.reservation.rates.map((id) => 'discord:admission:' + id),
        );
        assert.equal(evictedRateKeys, 3);
      }
      assert.equal((await submit(1, '406')).code, 'rate_limited');
      time = Date.now();
      await delay(60100 - (time % 60000));
      assert.equal((await submit(1, '406')).code, 'capacity');
      const first = await effects.claim(fresh.applicationId);
      assert.ok(first && (await effects.discard(first)));
      assert.equal((await submit(1, '406')).ok, true);
      const second = await effects.claim(fresh.applicationId);
      assert.ok(second && (await effects.discard(second)));
      minuteResets++;
    });
    assert.equal(accepted, 16);
    assert.equal(capacity, samples - accepted);
    assert.equal(collisions, 0);
    return {
      samples,
      concurrency,
      connections: connections.length,
      accepted,
      capacity,
      quotaDuplicateKeyErrors: collisions,
      eventDuplicateKeyErrors: duplicateEvents,
      duplicateReplays,
      minuteResets,
      evictedRateKeys,
      highWater,
      rates: values.redisSocket ? 'redis' : 'mongo',
      elapsedMs: Math.round(performance.now() - start),
    };
  } finally {
    clients.forEach((client) => client.disconnect());
    await Promise.all(connections.map((db) => db.disconnect()));
  }
}

const mongo = values.replicaSet
  ? await MongoMemoryReplSet.create({ replSet: { count: 1 } })
  : await MongoMemoryServer.create();
try {
  console.log(
    JSON.stringify(
      {
        topology: values.replicaSet ? 'replica set' : 'standalone',
        quota: await quota(mongo.getUri('quota')),
        recovery: await recoverLease(mongo.getUri('crash'), values.redisSocket),
        workers: await workers(values.redisSocket),
        pacing: await pacing(mongo.getUri('pace'), values.redisSocket),
      },
      null,
      2,
    ),
  );
} finally {
  await mongo.stop();
}

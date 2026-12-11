import { randomBytes } from 'node:crypto';
import { strict as assert } from 'node:assert';
import { parseArgs } from 'node:util';
import { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';

const require = createRequire(new URL('../../packages/data-schemas/package.json', import.meta.url));
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const {
  createDiscordInboxStorage,
  createDiscordEffectStorage,
  tenantStorage,
} = require('@librechat/data-schemas');

const { values } = parseArgs({ options: { redisSocket: { type: 'string' } } });

async function quota() {
  const mongo = await MongoMemoryServer.create();
  const connections = [new mongoose.Mongoose(), new mongoose.Mongoose()];
  const tenantId = 'discord-stage2-load';
  const clients = [];
  let collisions = 0;
  try {
    await Promise.all(
      connections.map((db) =>
        db.connect(mongo.getUri('quota'), {
          autoIndex: false,
          monitorCommands: true,
        }),
      ),
    );
    for (const db of connections) {
      const client = db.connection.getClient();
      client.on('commandSucceeded', ({ reply }) => {
        for (const error of reply.writeErrors ?? []) if (error.code === 11000) collisions++;
      });
      client.on('commandFailed', ({ failure }) => {
        if (failure.code === 11000) collisions++;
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
          else throw new Error('Unexpected durable admission result');
        }
        assert.ok(accepted <= 16);
      }
      for (let i = 0; i < accepted; i++) {
        const claim = await effects.claim(applicationId);
        assert.ok(claim);
        assert.ok(await effects.discard(claim));
      }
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
      duplicateKeyErrors: collisions,
      rates: values.redisSocket ? 'redis' : 'mongo',
      elapsedMs: Math.round(performance.now() - start),
    };
  } finally {
    clients.forEach((client) => client.disconnect());
    await Promise.all(connections.map((db) => db.disconnect()));
    await mongo.stop();
  }
}

console.log(JSON.stringify({ quota: await quota() }, null, 2));

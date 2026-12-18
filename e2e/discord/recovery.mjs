import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const require = createRequire(new URL('../../packages/data-schemas/package.json', import.meta.url));
const mongoose = require('mongoose');
const {
  tenantStorage,
  createDiscordInboxStorage,
  createDiscordEffectStorage,
} = require('@librechat/data-schemas');
const tenantId = 'stage2-recovery';
const applicationId = '778';
const policy = async () => ({
  leaseMs: 5000,
  admissionsPerMinute: { application: 100, actor: 100, channel: 100 },
});
const scoped = (run) => tenantStorage.run({ tenantId }, run);

// The child exits while it owns a real Mongo effect lease, before preparing a reply.
if (process.argv[2] === '--crash') {
  await mongoose.connect(process.argv[3], { autoIndex: false });
  const claim = await scoped(() =>
    createDiscordEffectStorage(mongoose, policy).claim(applicationId),
  );
  process.exit(claim?.stage === 'processing' ? 23 : 1);
}

export async function recoverLease(uri, socket) {
  const db = new mongoose.Mongoose();
  const api = createRequire(new URL('../../packages/api/package.json', import.meta.url));
  const cache = socket
    ? new (api('ioredis'))(socket, {
        keyPrefix: 'recovery:' + randomBytes(12).toString('hex') + ':',
      })
    : null;
  try {
    await db.connect(uri, { autoIndex: false });
    const inbox = createDiscordInboxStorage(
      db,
      randomBytes(32),
      policy,
      cache ? api('@librechat/api').createDiscordRateStore(cache) : undefined,
    );
    const effects = createDiscordEffectStorage(db, policy);
    const now = new Date();
    const item = {
      applicationId,
      eventId: '779',
      channelId: '780',
      actorId: '781',
      guildId: '782',
      bodyHash: 'ab'.repeat(32),
      encryptedPayload: 'v3:' + 'cd'.repeat(16) + ':0123',
      expiresAt: new Date(+now + 60_000),
    };
    const reply = 'v3:' + 'de'.repeat(16) + ':abcd';
    return await scoped(async () => {
      assert.equal((await inbox.submit(item, now)).ok, true);
      const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--crash', uri], {
        stdio: 'ignore',
        timeout: 15_000,
      });
      const [code] = await once(child, 'exit');
      assert.equal(code, 23);
      const durable = await db.connection
        .collection('discordinboxes')
        .findOne(
          { applicationId, eventId: item.eventId },
          { projection: { leaseId: 1, leaseUntil: 1 } },
        );
      assert.ok(durable.leaseId && durable.leaseUntil instanceof Date);
      const lost = { applicationId, eventId: item.eventId, leaseId: durable.leaseId };
      await delay(Math.max(0, +durable.leaseUntil - Date.now()) + 100);
      const next = await effects.claim(applicationId);
      assert.equal(next?.stage, 'processing');
      assert.notEqual(next.leaseId, lost.leaseId);
      assert.equal(await effects.prepare(lost, reply), false);
      assert.equal(await effects.prepare(next, reply), true);
      const delivery = await effects.claim(applicationId);
      assert.equal(delivery?.stage, 'reply');
      assert.equal(await effects.finish(delivery), true);
      assert.equal(await effects.claim(applicationId), null);
      assert.ok((await inbox.submit({ ...item, eventId: '783' }, new Date())).ok);
      const crashed = spawn(process.execPath, [fileURLToPath(import.meta.url), '--crash', uri], {
        stdio: 'ignore',
        timeout: 15_000,
      });
      assert.equal((await once(crashed, 'exit'))[0], 23);
      await db.connection
        .collection('discordinboxes')
        .updateOne(
          { applicationId, eventId: '783', state: 'processing' },
          { $set: { leaseUntil: new Date(0), expiresAt: new Date(0) } },
        );
      assert.ok((await inbox.submit({ ...item, eventId: '784' }, new Date())).ok);
      const successor = await effects.claim(applicationId);
      assert.equal(successor?.eventId, '784');
      assert.ok(await effects.discard(successor));
      return { crashedWorkers: 2, staleWritesAccepted: 0, settled: 1, reclaimedExpiredLanes: 1 };
    });
  } finally {
    cache?.disconnect();
    await db.disconnect();
  }
}

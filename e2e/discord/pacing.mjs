import http from 'node:http';
import { strict as assert } from 'node:assert';
import { randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';

const require = createRequire(new URL('../../packages/api/package.json', import.meta.url));
const {
  createDiscordPacer,
  createDiscordDeploymentKeys,
  createDiscordCredentialHealth,
  discordCredentialScope,
} = require('@librechat/api');
const {
  createDiscordPaceStore,
  createDiscordApplicationStorage,
  createDiscordHealthWriter,
} = require('@librechat/data-schemas');
const mongoose = require('mongoose');
const Redis = require('ioredis');

/** Send synthetic credentials only to a loopback recorder, through two independent pacers. */
export async function pacing(uri, socket) {
  const revoked = 'Bot ' + randomUUID();
  const healthy = 'Bot ' + randomUUID();
  const recovered = 'Bot ' + randomUUID();
  let recoveryCalls = 0;
  let recoveredHealth = 0;
  const misplaced = 'Bot ' + randomUUID();
  let misplacedCalls = 0;
  let reconciled = 0;
  const second = 'Bot ' + randomUUID();
  const prefix = 'discord-pace-test:' + randomUUID() + ':';
  let tripped = false;
  let probes = 0;
  let probe = false;
  let detections = 0;
  let leaks = 0;
  let healthyCalls = 0;
  let webhookCalls = 0;
  let rate;
  let since = 0;
  const server = http.createServer((req, res) => {
    const auth = req.headers.authorization;
    if (auth === revoked) {
      if (!tripped) detections++;
      else if (probe) probes++;
      else leaks++;
      res.writeHead(401).end();
    } else if (auth === misplaced) {
      misplacedCalls++;
      res.writeHead(401).end();
    } else if (auth === recovered) {
      res.writeHead(++recoveryCalls === 1 ? 503 : 200).end();
    } else if (auth === healthy || auth === second) {
      healthyCalls++;
      if (rate && req.url === '/api/v10/channels/81') {
        since = performance.now();
        res
          .writeHead(429, {
            'x-ratelimit-scope': rate,
            'x-ratelimit-bucket': 'channel',
            'content-type': 'application/json',
          })
          .end(JSON.stringify({ retry_after: 0.3751 }));
        rate = undefined;
      } else {
        res.writeHead(200).end();
      }
    } else {
      webhookCalls++;
      res.writeHead(401).end();
    }
  });
  const databases = [new mongoose.Mongoose(), new mongoose.Mongoose()];
  const redis = [];
  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = 'http://127.0.0.1:' + server.address().port;
    const peers = await Promise.all(
      databases.map(async (db) => {
        await db.connect(uri, { autoIndex: false });
        const cache = socket
          ? new Redis(socket, { keyPrefix: prefix, maxRetriesPerRequest: 1 })
          : null;
        if (cache) redis.push(cache);
        return createDiscordPacer({
          mongo: createDiscordPaceStore(db),
          redis: cache,
          policy: async () => ({
            pacer: {
              invalidThreshold: 3,
              probeDelayMs: 2000,
              maxProbeDelayMs: 8000,
              timeoutMs: 10_000,
            },
          }),
          fetch: (url, init) => fetch(new URL(new URL(url).pathname, origin), init),
          health: async (id, token, invalid) => {
            if ('Bot ' + token === misplaced) {
              if (id !== '731') return false;
              assert.ok(invalid);
              reconciled++;
              return true;
            }
            assert.equal(id, '731');
            if ('Bot ' + token === revoked) tripped = invalid;
            else {
              assert.equal(invalid, false);
              if ('Bot ' + token === recovered) recoveredHealth++;
            }
          },
        });
      }),
    );
    const call = async (index, auth, path = '/applications/@me', app = '731', signal) => {
      const result = await peers[index % 2](
        'https://discord.com/api/v10' + path,
        { headers: auth ? { Authorization: auth } : {}, signal },
        app,
      );
      await result.arrayBuffer();
      return result.status;
    };
    const token = randomUUID();
    const app = '790';
    const generation = randomUUID();
    const owner = new mongoose.Types.ObjectId();
    const keys = createDiscordDeploymentKeys({ CREDS_KEY: randomBytes(32).toString('hex') });
    const applications = createDiscordApplicationStorage(databases[0]);
    const write = createDiscordHealthWriter(databases[0]);
    const scope = discordCredentialScope(undefined, app, generation);
    const collection = databases[0].models.DiscordApplication.collection;
    await databases[0].connection.collection('users').insertOne({ _id: owner });
    await collection.insertOne({
      _id: app,
      createdBy: String(owner),
      generation,
      revision: randomUUID(),
      credentialEpoch: 1,
      botUserId: '791',
      publicKey: 'aa'.repeat(32),
      encryptedClientSecret: keys.seal('cred', randomUUID(), scope),
      encryptedBotToken: keys.seal('cred', token, scope),
    });
    let rotate = false;
    let unavailable = false;
    const health = createDiscordCredentialHealth({
      applications,
      keys,
      write: async (...args) => {
        if (unavailable) {
          unavailable = false;
          throw new Error('test health store interruption');
        }
        if (rotate) {
          rotate = false;
          await collection.updateOne(
            { _id: app },
            {
              $set: {
                revision: randomUUID(),
                encryptedBotToken: keys.seal('cred', randomUUID(), scope),
              },
            },
          );
        }
        return write(...args);
      },
    });
    let status = 200;
    let cancelProbe;
    let upstream = 0;
    let advanced = 0;
    const probePeers = databases.map((db) => {
      const storage = createDiscordPaceStore(db);
      return createDiscordPacer({
        mongo: {
          ...storage,
          now: async () => (await storage.now()) + advanced,
          async write(...args) {
            const written = await storage.write(...args);
            if (written && args[2].permit && cancelProbe) {
              cancelProbe.abort();
              cancelProbe = undefined;
            }
            return written;
          },
        },
        redis: null,
        health,
        policy: async () => ({
          pacer: {
            invalidThreshold: 3,
            probeDelayMs: 2000,
            maxProbeDelayMs: 8000,
            timeoutMs: 10_000,
          },
        }),
        fetch: async () => {
          upstream++;
          if (status === 0) throw new Error('test network interruption');
          if (status === 403) return Response.json({ code: 50013 }, { status });
          return new Response(null, { status });
        },
      });
    });
    const testProbe = (i, application = app, signal = AbortSignal.timeout(12_000)) =>
      probePeers[i % 2](
        'https://discord.com/api/v10/applications/@me',
        { headers: { authorization: 'Bot ' + token }, signal },
        application,
      );
    await testProbe(0);
    status = 401;
    for (let i = 0; i < 3; i++) await testProbe(i, '');
    assert.equal((await testProbe(1)).status, 401);
    assert.equal((await applications.read(app)).healthStatus, 'token_invalid');
    assert.equal(upstream, 4);
    advanced += 2100;
    cancelProbe = new AbortController();
    await assert.rejects(testProbe(0, app, cancelProbe.signal), { name: 'AbortError' });
    await Promise.all([testProbe(0), testProbe(1)]);
    assert.equal(upstream, 5);
    advanced += 4100;
    status = 0;
    await assert.rejects(testProbe(0), /test network interruption/);
    advanced += 2100;
    assert.equal((await testProbe(1)).status, 401);
    assert.equal(upstream, 6);
    advanced += 6100;
    status = 403;
    unavailable = true;
    assert.equal((await testProbe(0)).status, 403);
    assert.equal((await applications.read(app)).healthStatus, 'token_invalid');
    assert.equal((await testProbe(1)).status, 403);
    assert.equal((await applications.read(app)).healthStatus, undefined);
    status = 401;
    await testProbe(0);
    await testProbe(1);
    rotate = true;
    await testProbe(0);
    assert.equal(rotate, false);
    assert.equal((await applications.read(app)).healthStatus, undefined);
    let accountingFaultArrivals = 0;
    if (socket) {
      // Fail exactly the second invalid-counter write, then move the two clients beyond the old lease.
      let fail = false;
      let offset = 0;
      const faultPeers = databases.map((db, i) => {
        const cache = redis[i];
        const intercepted =
          (method) =>
          (...args) => {
            if (fail && args.length > 3 && String(args[2]).includes('invalid/')) {
              fail = false;
              throw new Error('injected accounting failure');
            }
            return cache[method](...args);
          };
        const store = createDiscordPaceStore(db);
        return createDiscordPacer({
          mongo: { ...store, now: async () => (await store.now()) + offset },
          redis: { eval: intercepted('eval'), evalsha: intercepted('evalsha') },
          policy: async () => ({
            pacer: {
              invalidThreshold: 3,
              probeDelayMs: 2000,
              maxProbeDelayMs: 8000,
              timeoutMs: 10_000,
            },
          }),
          fetch: async () => {
            accountingFaultArrivals++;
            return new Response(null, { status: 401 });
          },
          health: async () => true,
        });
      });
      const headers = { authorization: 'Bot ' + randomUUID() };
      for (let i = 0; i < 4; i++) {
        if (i === 1) fail = true;
        if (i === 2) offset += 15_500;
        assert.equal(
          (
            await faultPeers[i % 2](
              'https://discord.com/api/v10/users/@me',
              { headers, signal: AbortSignal.timeout(12_000) },
              '776',
            )
          ).status,
          401,
        );
      }
      assert.equal(fail, false);
      assert.equal(
        accountingFaultArrivals,
        3,
        'a lost telemetry write must not permit a fourth revoked request',
      );
    }
    const samples = 128;
    const concurrency = 16;
    for (let offset = 0; offset < samples; offset += concurrency) {
      const outcomes = await Promise.all(
        Array.from({ length: concurrency }, (_, i) =>
          call(offset + i, revoked, '/channels/' + (80 + (i % 8)) + '/pins'),
        ),
      );
      assert.ok(outcomes.every((status) => status === 401));
    }
    assert.equal(tripped, true);
    assert.equal(detections, 3);
    assert.equal(leaks, 0);
    for (let i = 0; i < 3; i++)
      assert.equal(await call(i, misplaced, '/applications/@me', '732'), 401);
    assert.equal(reconciled, 0);
    assert.equal(await call(0, misplaced), 401);
    assert.equal(await call(1, misplaced), 401);
    assert.equal(reconciled, 1);
    assert.equal(misplacedCalls, 3);
    assert.equal(await call(0, recovered), 503);
    assert.equal(await call(1, recovered), 200);
    assert.equal(recoveredHealth, 1);
    assert.equal(await call(0, healthy), 200);
    assert.equal(await call(1, undefined, '/webhooks/123/synthetic/messages/@original'), 401);
    const resetMs = {};
    for (const scope of ['user', 'shared', 'global']) {
      rate = scope;
      assert.equal(await call(0, healthy, '/channels/81'), 429);
      const target = scope === 'global' ? '/users/@me' : '/channels/81';
      const before = healthyCalls;
      const credential = scope === 'shared' ? second : healthy;
      if (socket) {
        const cache = redis[0];
        const records = await cache.keys(prefix + 'discord:pacer:*');
        for (const id of records) await cache.del(id.slice(prefix.length));
      }
      assert.equal(await call(1, credential, target, '731', AbortSignal.timeout(2000)), 429);
      assert.equal(healthyCalls, before);
      // Discord starts its reset when it responds. Each pacer applies the complete
      // duration after receiving that response and committing its shared floor.
      await delay(378);
      assert.equal(await call(1, credential, target, '731', AbortSignal.timeout(2000)), 200);
      resetMs[scope] = Math.round(performance.now() - since);
      assert.ok(resetMs[scope] >= 376);
    }
    await delay(2010);
    probe = true;
    const half = await Promise.all(Array.from({ length: concurrency }, (_, i) => call(i, revoked)));
    probe = false;
    assert.ok(half.every((status) => status === 401));
    assert.equal(probes, 1);
    assert.equal(leaks, 0);
    return {
      rates: socket ? 'redis' : 'mongo',
      clients: 2,
      samples,
      concurrency,
      detection401s: detections,
      accountingFaultArrivals,
      ordinaryPostTripArrivals: leaks,
      halfOpenProbes: probes,
      recoveredHealth,
      successfulProbeClearedHealth: true,
      staleCredentialHealthUpdates: 0,
      reconciledApplicationHealth: reconciled,
      healthyCalls,
      isolatedWebhookCalls: webhookCalls,
      resetMs,
    };
  } finally {
    redis.forEach((client) => client.disconnect());
    await Promise.all(databases.map((db) => db.disconnect()));
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

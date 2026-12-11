import http from 'node:http';
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';

const require = createRequire(new URL('../../packages/api/package.json', import.meta.url));
const { createDiscordPacer } = require('@librechat/api');
const { createDiscordPaceStore } = require('@librechat/data-schemas');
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
          .end(JSON.stringify({ retry_after: 0.1251 }));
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
    const call = async (index, auth, path = '/applications/@me', app = '731') => {
      const result = await peers[index % 2](
        'https://discord.com/api/v10' + path,
        { headers: auth ? { Authorization: auth } : {} },
        app,
      );
      await result.arrayBuffer();
      return result.status;
    };
    const samples = 128;
    const concurrency = 16;
    for (let offset = 0; offset < samples; offset += concurrency) {
      const outcomes = await Promise.all(
        Array.from({ length: concurrency }, (_, i) => call(offset + i, revoked)),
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
      assert.equal(await call(1, scope === 'shared' ? second : healthy, target), 200);
      resetMs[scope] = Math.round(performance.now() - since);
      assert.ok(resetMs[scope] >= 126);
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
      ordinaryPostTripArrivals: leaks,
      halfOpenProbes: probes,
      recoveredHealth,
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

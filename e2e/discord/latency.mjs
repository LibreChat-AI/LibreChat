import { strict as assert } from 'node:assert';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createPrivateKey, randomBytes, sign } from 'node:crypto';
import { parseArgs } from 'node:util';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';

const { values } = parseArgs({
  options: {
    origin: { type: 'string' },
    fixture: { type: 'string' },
    samples: { type: 'string', default: '1000' },
    warmup: { type: 'string', default: '100' },
    rate: { type: 'string', default: '20' },
    expect: { type: 'string', default: '4' },
    verifyStorage: { type: 'boolean', default: false },
    webhookLog: { type: 'string' },
  },
});
const fixture = JSON.parse(await readFile(values.fixture, 'utf8'));
const key = createPrivateKey(fixture.privateKey);
const endpoint = new URL('/discord/' + fixture.applicationId + '/interactions', values.origin);
const copy = JSON.parse(
  await readFile(
    new URL('../../packages/api/src/channels/discord/locales/en.json', import.meta.url),
    'utf8',
  ),
);
const samples = Number(values.samples);
const warmup = Number(values.warmup);
const rate = Number(values.rate);
const expected = Number(values.expect);
assert.ok([samples, rate, warmup].every((n) => Number.isSafeInteger(n) && n > 0));
assert.ok([4, 5].includes(expected));
const eventIds = [];
const countWebhooks = async () =>
  values.webhookLog ? (await readFile(values.webhookLog, 'utf8')).split('\n').length - 1 : 0;
const webhookStart = await countWebhooks();
let serial = BigInt(randomBytes(2).readUInt16BE());
async function send(command, i) {
  const ms = Date.now();
  const linked = i % 2 === 0;
  const id = (((BigInt(ms) - 1420070400000n) << 22n) | ++serial % 4194304n).toString();
  const user = linked
    ? fixture.linkedActor
    : String(BigInt(fixture.unlinkedActor) + BigInt(i % 64));
  if (values.verifyStorage) eventIds.push(id);
  const body = JSON.stringify({
    application_id: fixture.applicationId,
    id,
    type: 2,
    guild_id: fixture.guildId,
    channel_id: fixture.channelId,
    member: { user: { id: user } },
    token: 'stage2-test-only-' + id,
    data: { id: fixture.commands[command], type: 1, name: command },
  });
  const timestamp = String(Math.floor(ms / 1000));
  const response = await fetch(endpoint, {
    method: 'POST',
    redirect: 'error',
    body,
    signal: AbortSignal.timeout(5000),
    headers: {
      'content-type': 'application/json',
      'x-signature-timestamp': timestamp,
      'x-signature-ed25519': sign(null, Buffer.from(timestamp + body), key).toString('hex'),
    },
  });
  const data = await response.json();
  if (response.status !== 200 || data.type !== expected || data.data?.flags !== 64) {
    throw new Error('http_' + response.status + '_type_' + (Number(data.type) || 0));
  }
  if (expected !== 4) return;
  assert.deepEqual(data.data.allowed_mentions?.parse, []);
  if (linked) assert.equal(data.data.content, copy.linked);
  else if (command === 'status') assert.equal(data.data.content, copy.notLinked);
  else {
    assert.ok([copy.start, copy.startPin].includes(data.data.content));
    assert.ok(
      data.data.components[0].components.some(
        (button) => button.style === 5 && new URL(button.url).hash.startsWith('#discord.'),
      ),
    );
  }
}
async function run(command, count) {
  const start = performance.now();
  const elapsed = [];
  const failures = {};
  const requests = [];
  for (let i = 0; i < count; i++) {
    const due = start + (1000 * i) / rate;
    const wait = due - performance.now();
    if (wait > 0) await delay(wait);
    requests.push(
      send(command, i)
        .then(() => elapsed.push(performance.now() - due))
        .catch((error) => {
          // Assertions may include private link URLs. Report only the error category.
          const reason = /^http_\d+_type_\d+$/.test(error.message) ? error.message : error.name;
          failures[reason] = (failures[reason] ?? 0) + 1;
        }),
    );
  }
  await Promise.all(requests);
  elapsed.sort((a, b) => a - b);
  const nearest = (percent) => {
    const value = elapsed[Math.ceil((count * percent) / 100) - 1];
    return value == null ? null : Math.round(value * 100) / 100;
  };
  return {
    count,
    successes: elapsed.length,
    failures,
    p50Ms: nearest(50),
    p95Ms: nearest(95),
    elapsedMs: Math.round(performance.now() - start),
  };
}
const results = {};
for (const command of ['status', 'link']) {
  const cold = await run(command, 1);
  const warm = await run(command, warmup);
  const measured = await run(command, samples);
  results[command] = { cold, warm, measured };
}
let storage;
if (values.verifyStorage) {
  assert.equal(expected, 4);
  const require = createRequire(
    new URL('../../packages/data-schemas/package.json', import.meta.url),
  );
  const mongoose = require('mongoose');
  const { cleanMongoUri } = require('@librechat/data-schemas');
  try {
    await mongoose.connect(cleanMongoUri(process.env.MONGO_URI), {
      autoIndex: false,
      serverSelectionTimeoutMS: 5000,
    });
    const rows = mongoose.connection.collection('discordinboxes');
    const filter = { applicationId: fixture.applicationId, eventId: { $in: eventIds } };
    const [total, completedDirect] = await Promise.all([
      rows.countDocuments(filter),
      rows.countDocuments({
        ...filter,
        state: 'completed',
        direct: true,
        encryptedPayload: { $exists: false },
      }),
    ]);
    storage = {
      sent: eventIds.length,
      total,
      completedDirect,
      durableCount: total - completedDirect,
    };
  } finally {
    await mongoose.disconnect();
  }
}
const webhookCalls = values.webhookLog ? (await countWebhooks()) - webhookStart : undefined;
console.log(
  JSON.stringify(
    { origin: endpoint.origin, rate, expected, results, storage, webhookCalls },
    null,
    2,
  ),
);
if (storage && (storage.sent !== storage.total || storage.completedDirect !== storage.total))
  process.exitCode = 1;
if (webhookCalls) process.exitCode = 1;
if (
  Object.values(results).some(
    ({ cold, warm, measured }) =>
      cold.successes !== 1 ||
      warm.successes !== warmup ||
      measured.successes !== samples ||
      (expected === 4 && measured.p95Ms >= 150),
  )
) {
  process.exitCode = 1;
}

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const { mkdtemp, readFile, writeFile, rm } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { chromium } = require('@playwright/test');
const { MongoClient } = require('mongodb');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { stopGroup } = require('../byom/process.mjs');
const { templates, model, provider, startProvider } = require('./provider.cjs');

async function startFixture(lifecycle) {
  const root = path.resolve(__dirname, '../..');
  const port = Number(process.env.HEADER_TEST_PORT ?? 3290);
  assert.ok(Number.isInteger(port) && port > 0 && port < 65534, 'invalid fixture port');
  const appURL = `http://127.0.0.1:${port}`;
  const tmp = await lifecycle.acquire(
    () => mkdtemp(path.join(os.tmpdir(), 'lc-headers-')),
    (dir) => rm(dir, { recursive: true, force: true }),
  );
  const mongo = await lifecycle.acquire(
    () =>
      MongoMemoryServer.create({
        instance: { ip: '127.0.0.1', port: port + 2, portGeneration: false },
      }),
    (instance) => instance.stop(),
  );
  assert.equal(mongo.instanceInfo.port, port + 2);
  const mongoUri = mongo.getUri('header-fixture');
  const client = await lifecycle.acquire(
    () => new MongoClient(mongoUri).connect(),
    (c) => c.close(),
  );
  const received = await startProvider(lifecycle, port);
  const configPath = path.join(tmp, 'librechat.yaml');
  await writeFile(
    configPath,
    JSON.stringify({
      version: '1.3.11',
      cache: true,
      interface: {
        agents: { use: true, create: true },
        remoteAgents: { use: true, create: true },
      },
      endpoints: {
        agents: {},
        custom: [
          {
            name: provider,
            apiKey: 'fixture-only',
            baseURL: `http://127.0.0.1:${port + 1}/v1`,
            headers: templates,
            models: { default: [model], fetch: false },
            titleConvo: false,
          },
        ],
      },
    }),
  );
  const env = Object.fromEntries(
    ['HOME', 'PATH', 'TMPDIR', 'SystemRoot']
      .filter((k) => process.env[k])
      .map((k) => [k, process.env[k]]),
  );
  // dotenv only fills unassigned keys. Neutralize checkout-specific settings before spawning.
  const dotEnv = await readFile(path.join(root, '.env'), 'utf8').catch((err) => {
    if (err.code !== 'ENOENT') throw err;
    return '';
  });
  for (const key of Object.keys(require('dotenv').parse(dotEnv))) env[key] ??= '';
  const secret = () => randomBytes(32).toString('hex');
  const app = await lifecycle.acquire(async () => {
    const child = spawn(process.execPath, ['api/server/index.js'], {
      cwd: root,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...env,
        HOST: '127.0.0.1',
        PORT: String(port),
        CONFIG_PATH: configPath,
        NODE_ENV: 'production',
        MONGO_URI: mongoUri,
        DOMAIN_CLIENT: appURL,
        DOMAIN_SERVER: appURL,
        CREDS_KEY: secret(),
        CREDS_IV: randomBytes(16).toString('hex'),
        JWT_SECRET: secret(),
        JWT_REFRESH_SECRET: secret(),
        ALLOW_EMAIL_LOGIN: 'true',
        ALLOW_REGISTRATION: 'true',
        LOGIN_MAX: '7',
        LOGIN_WINDOW: '5',
        REGISTER_MAX: '5',
        REGISTER_WINDOW: '60',
        ALLOW_UNVERIFIED_EMAIL_LOGIN: 'true',
        ALLOW_SOCIAL_LOGIN: 'false',
        SEARCH: 'false',
        ENDPOINTS: 'agents,custom',
        TITLE_CONVO: 'false',
        CHECK_BALANCE: 'false',
        USE_REDIS: 'false',
        USE_REDIS_STREAMS: 'false',
        TRUST_TENANT_HEADER: 'true',
        NO_INDEX: 'true',
        SCHEDULES_SINGLE_PROCESS: 'true',
        LOG_TO_FILE: 'false',
        DEBUG_CONSOLE: 'true',
        CONSOLE_JSON: 'true',
      },
    });
    await once(child, 'spawn');
    return child;
  }, stopGroup);
  let logs = '';
  const collect = (chunk) => {
    logs += chunk;
  };
  app.stdout.on('data', collect);
  app.stderr.on('data', collect);
  for (let i = 0; i < 360; i++) {
    if (app.exitCode !== null || app.signalCode !== null)
      throw new Error('LibreChat exited during startup');
    if (
      await fetch(appURL + '/readyz', { signal: AbortSignal.timeout(1500) })
        .then((r) => r.ok)
        .catch(() => false)
    )
      break;
    await delay(250);
  }
  assert.ok((await fetch(appURL + '/readyz', { signal: AbortSignal.timeout(1500) })).ok);
  assert.ok(
    logs.includes('Server listening at ' + appURL),
    'the spawned LibreChat server owns the app port',
  );
  const browser = await lifecycle.acquire(
    () => chromium.launch({ channel: process.env.E2E_CHROMIUM_CHANNEL }),
    (b) => b.close(),
  );
  const { version: mongodb } = await client.db().admin().command({ buildInfo: 1 });
  console.log(
    JSON.stringify({
      node: process.version,
      mongodb,
      chromium: browser.version(),
      sdk: require('../../node_modules/@librechat/agents/package.json').version,
      ports: [port, port + 1, port + 2],
    }),
  );
  return { appURL, received, browser, client, getLogs: () => logs };
}
module.exports = { startFixture };

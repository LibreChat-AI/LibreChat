const { createRequire } = require('node:module');
const { randomBytes } = require('node:crypto');
const { mkdtemp, writeFile, rm } = require('node:fs/promises');
const { once } = require('node:events');
const { resolve, join } = require('node:path');
const { tmpdir } = require('node:os');
const assert = require('node:assert/strict');
const cluster = require('node:cluster');

/** File names have the separator of the system, ids in the source always have "/". */
const toPosixPath = (value) => value.replaceAll('\\', '/');

if (process.env.DISCORD_CLUSTER_OBSERVER === '1') {
  // Wrap the real lifecycle methods so shutdown is observed after the queue has drained.
  const Module = require('node:module');
  const load = Module._load;
  Module._load = function (id, parent, ...args) {
    const value = load.call(this, id, parent, ...args);
    const from = toPosixPath(parent?.filename ?? '');
    if (id === '@librechat/api' && from.endsWith('/server/experimental.js')) {
      return {
        ...value,
        createStartupReadiness(...options) {
          const ready = value.createStartupReadiness(...options);
          return {
            ...ready,
            markReady() {
              ready.markReady();
              process.send({ lifecycle: 'ready', shared: value.GenerationJobManager.isRedis });
            },
          };
        },
      };
    }
    if (toPosixPath(id).endsWith('/services/DiscordControl')) {
      return {
        ...value,
        startWorker(...options) {
          value.startWorker(...options);
          process.send({ lifecycle: 'start' });
        },
        async stopWorker() {
          await value.stopWorker();
          process.send({ lifecycle: 'stop' });
        },
      };
    }
    return value;
  };
} else {
  const { test } = require('node:test');
  const root = resolve(__dirname, '../..');
  const local = createRequire(join(root, 'packages/api/package.json'));
  const redis = process.env.DISCORD_CLUSTER_TEST_REDIS;
  for (const placement of ['api', 'external']) {
    test(
      `clustered Discord ${placement} placement starts before readiness and drains on SIGTERM`,
      {
        skip:
          placement === 'external' && !redis
            ? 'Set DISCORD_CLUSTER_TEST_REDIS to a disposable Redis URI'
            : false,
      },
      async () => {
        const db = await local('mongodb-memory-server').MongoMemoryServer.create();
        const cwd = await mkdtemp(join(tmpdir(), 'discord-cluster-'));
        let worker;
        try {
          const config = join(cwd, 'librechat.yaml');
          await writeFile(
            config,
            `version: 1.3.8\nendpoints:\n  agents:\n    channels:\n      enabled: true\n      discord:\n        enabled: true\n        worker:\n          placement: ${placement}\n`,
          );
          cluster.setupPrimary({
            exec: join(root, 'api/server/experimental.js'),
            cwd,
            execArgv: ['--require', __filename],
            silent: true,
          });
          // cluster.fork normally inherits the invoking shell, including provider credentials.
          const empty = Object.fromEntries(Object.keys(process.env).map((key) => [key, '']));
          worker = cluster.fork({
            ...empty,
            PATH: process.env.PATH,
            HOME: cwd,
            HOST: '127.0.0.1',
            PORT: '0',
            DISCORD_CLUSTER_OBSERVER: '1',
            CONFIG_PATH: config,
            NODE_ENV: 'test',
            MONGO_URI: db.getUri(),
            USE_REDIS: String(placement === 'external'),
            USE_REDIS_STREAMS: String(placement === 'external'),
            /** Left out without a Redis: the server cannot read an empty address. */
            REDIS_URI: redis,
            REDIS_KEY_PREFIX: 'discord-cluster-' + randomBytes(8).toString('hex') + ':',
            SEARCH: 'false',
            CREDS_KEY: randomBytes(32).toString('hex'),
            CREDS_IV: randomBytes(16).toString('hex'),
            JWT_SECRET: randomBytes(32).toString('hex'),
            JWT_REFRESH_SECRET: randomBytes(32).toString('hex'),
          });
          let output = '';
          const keep = (chunk) => {
            output = (output + chunk).slice(-16_000);
          };
          worker.process.stdout.on('data', keep);
          worker.process.stderr.on('data', keep);
          let shared;
          const events = [];
          const deadline = AbortSignal.timeout(45_000);
          /** Unlike `exit`, it comes after the last output. */
          const closed = once(worker.process, 'close', { signal: deadline });
          worker.on('message', (message) => {
            const { lifecycle } = message;
            if (!lifecycle) return;
            events.push(lifecycle);
            if (lifecycle === 'ready') {
              shared = message.shared;
              worker.process.kill('SIGTERM');
            }
          });
          let end = 'has not ended';
          try {
            const [code, signal] = await closed;
            end = `ended with ${signal ?? `code ${code}`}`;
            assert.deepEqual(events, ['start', 'ready', 'stop']);
            assert.equal(shared, placement === 'external');
            assert.equal(code, 0);
          } catch (cause) {
            const seen = events.join(', ') || 'none';
            throw new Error(`${cause.message}\nThe worker ${end}. Events: ${seen}\n${output}`, {
              cause,
            });
          }
        } finally {
          if (worker && !worker.isDead()) {
            const exited = once(worker, 'exit');
            worker.process.kill('SIGKILL');
            await exited;
          }
          await db.stop();
          await rm(cwd, { force: true, recursive: true });
        }
      },
    );
  }
}

const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { MongoMemoryServer } = require('mongodb-memory-server');

const root = path.resolve(__dirname, '../..');
const sockets = new Set();
/** Accepts connections and never answers: the app's Redis clients hold their sockets open. */
const redis = net.createServer((socket) => {
  sockets.add(socket);
  socket.on('error', () => {});
  socket.on('close', () => sockets.delete(socket));
});
/** Minimal RESP2 responder so both ioredis and @keyv/redis reach `ready` and log if loaded. */
const readyRedis = net.createServer((socket) => {
  sockets.add(socket);
  socket.on('error', () => {});
  socket.on('close', () => sockets.delete(socket));
  socket.on('data', (chunk) => {
    const text = chunk.toString('utf8');
    const commands = text.split(/(?=\*\d+\r\n)/).filter(Boolean);
    for (const command of commands) {
      const upper = command.toUpperCase();
      if (upper.includes('\r\nHELLO\r\n')) {
        socket.write("-ERR unknown command 'HELLO'\r\n");
      } else if (upper.includes('\r\nPING\r\n')) {
        socket.write('+PONG\r\n');
      } else if (upper.includes('\r\nINFO\r\n')) {
        socket.write('$11\r\nloading:0\r\n\r\n');
      } else {
        socket.write('+OK\r\n');
      }
    }
  });
});
let mongo;
let closedRedisPort;

function run(args, envOverrides = {}, timeout = 30_000) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: root,
      env: {
        ...process.env,
        MONGO_URI: mongo.getUri('exit_cli'),
        USE_REDIS: 'true',
        USE_REDIS_CLUSTER: 'false',
        REDIS_URI: `redis://127.0.0.1:${redis.address().port}`,
        LOG_TO_FILE: 'false',
        ...envOverrides,
      },
      timeout,
      killSignal: 'SIGKILL',
    });
    const output = { stdout: '', stderr: '' };
    child.stdout.on('data', (chunk) => (output.stdout += chunk));
    child.stderr.on('data', (chunk) => (output.stderr += chunk));
    child.on('error', reject);
    child.on('close', (status, signal) => resolve({ status, signal, ...output }));
  });
}

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await Promise.all([
    new Promise((resolve) => redis.listen(0, '127.0.0.1', resolve)),
    new Promise((resolve) => readyRedis.listen(0, '127.0.0.1', resolve)),
    new Promise((resolve) => {
      const probe = net.createServer();
      probe.listen(0, '127.0.0.1', () => {
        closedRedisPort = probe.address().port;
        probe.close(resolve);
      });
    }),
  ]);
}, 60_000);

afterAll(async () => {
  sockets.forEach((socket) => socket.destroy());
  await Promise.all([
    new Promise((resolve) => redis.close(resolve)),
    new Promise((resolve) => readyRedis.close(resolve)),
  ]);
  await mongo?.stop();
});

it.each([
  ['migrate-agent-mcp-grants.js', /Dry run: nothing was changed.*Agents left with a name/s],
  ['migrate-azure-blob-urls.js', /\{.*\}/s],
  ['migrate-mcp-reservations.js', /dryRun: true/],
  ['migrate-slack-workspace-identities.js', /\{.*\}/s],
  ['migrate-slack-workspaces.js', /dryRun: true/],
  ['migrate-tenant-indexes.js', /Warming up/],
  ['recover-code-uploads.js', /\{.*\}/s],
])(
  '%s ends with 0 after a dry run while Redis stays connected',
  async (script, report) => {
    const result = await run([`config/${script}`, '--dry-run']);
    expect(result).toMatchObject({ status: 0, signal: null });
    expect(result.stdout).toMatch(report);
  },
  60_000,
);

it('setup-code.js ends with 0 after printing its help while Redis stays connected', async () => {
  const result = await run(['config/setup-code.js', '--help']);
  expect(result).toMatchObject({ status: 0, signal: null });
  expect(result.stdout).toContain('Usage:');
}, 60_000);

it.each([
  ['migrate-agent-mcp-grants.js', '--batch-size=0', 'batchSize must be a positive integer'],
  ['postgres.js', '--unknown', 'PostgreSQL operation failed'],
])(
  '%s ends with 1 after a failure while Redis stays connected',
  async (script, arg, message) => {
    const result = await run([`config/${script}`, arg]);
    expect(result).toMatchObject({ status: 1, signal: null });
    expect(result.stderr).toContain(message);
  },
  60_000,
);

it('writes all piped output before it exits', async () => {
  const code = `const { exitWhenFlushed } = require('./config/helpers');
    setInterval(() => {}, 1000);
    process.stdout.write('x'.repeat(5_000_000) + 'end');
    exitWhenFlushed();`;
  const result = await run(['-e', code]);
  expect(result.status).toBe(0);
  expect(result.stdout).toHaveLength(5_000_003);
}, 60_000);

it('keeps recover-code-uploads.js stdout pure JSON when Redis is ready or unreachable', async () => {
  const ready = await run(['config/recover-code-uploads.js', '--dry-run'], {
    REDIS_URI: `redis://127.0.0.1:${readyRedis.address().port}`,
  });
  expect(ready).toMatchObject({ status: 0, signal: null });
  expect(JSON.parse(ready.stdout)).toMatchObject({ dryRun: true, matchedFiles: 0 });

  const down = await run(['config/recover-code-uploads.js', '--dry-run'], {
    REDIS_URI: `redis://127.0.0.1:${closedRedisPort}`,
  });
  expect(down).toMatchObject({ status: 0, signal: null });
  expect(JSON.parse(down.stdout)).toMatchObject({ dryRun: true, matchedFiles: 0 });
}, 60_000);

it.each([
  ['config/recover-code-uploads.js', '--help', 'Usage:'],
  ['config/setup-code.js', '--help', 'Usage:'],
])(
  '%s %s succeeds when USE_REDIS=true and REDIS_URI is unset',
  async (script, flag, expected) => {
    const result = await run([script, flag], { REDIS_URI: '' });
    expect(result).toMatchObject({ status: 0, signal: null });
    expect(result.stdout).toContain(expected);
  },
  60_000,
);

it.each([
  ['config/migrate-slack-workspace-identities.js', '--dry-run'],
  ['config/migrate-agent-favorite-counts.js', '--dry-run'],
  ['config/migrate-search-tokens.js', '--dry-run'],
])(
  '%s %s succeeds without Redis log noise when Redis is ready or unreachable',
  async (script, flag) => {
    for (const port of [readyRedis.address().port, closedRedisPort]) {
      const result = await run([script, flag], { REDIS_URI: `redis://127.0.0.1:${port}` });
      expect(result).toMatchObject({ status: 0, signal: null });
      expect(result.stdout).not.toMatch(/ioredis client|@keyv\/redis/);
    }
  },
  60_000,
);

it.each([
  ['api/recover-skill-upload.js', '--help', 'Usage: recover-skill-upload'],
  ['api/recover-file-embeddings.js', '--help', 'Usage: npm run recover-file-embeddings'],
])(
  '%s %s exits cleanly with no Redis log lines when Redis is ready',
  async (script, flag, expected) => {
    const result = await run([script, flag], {
      REDIS_URI: `redis://127.0.0.1:${readyRedis.address().port}`,
    });
    expect(result).toMatchObject({ status: 0, signal: null });
    expect(result.stdout).toContain(expected);
    expect(result.stdout).not.toMatch(/ioredis client|@keyv\/redis/);
  },
  60_000,
);

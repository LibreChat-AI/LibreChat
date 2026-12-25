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
let mongo;

function run(args, timeout = 30_000) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: root,
      env: {
        ...process.env,
        MONGO_URI: mongo.getUri('exit_cli'),
        USE_REDIS: 'true',
        USE_REDIS_CLUSTER: 'false',
        REDIS_URI: `redis://127.0.0.1:${redis.address().port}`,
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
  await new Promise((resolve) => redis.listen(0, '127.0.0.1', resolve));
}, 60_000);

afterAll(async () => {
  sockets.forEach((socket) => socket.destroy());
  await new Promise((resolve) => redis.close(resolve));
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

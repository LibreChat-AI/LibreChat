const path = require('node:path');
const { spawnSync } = require('node:child_process');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const root = path.resolve(__dirname, '../..');
let mongo;
let connection;

function run(args = [], envOverrides = {}) {
  return spawnSync(process.execPath, ['config/recover-code-uploads.js', ...args], {
    cwd: root,
    env: {
      ...process.env,
      MONGO_URI: mongo.getUri('code_upload_recovery_cli'),
      MONGO_AUTO_INDEX: 'true',
      MONGO_AUTO_CREATE: 'true',
      ...envOverrides,
    },
    encoding: 'utf8',
    timeout: 20_000,
  });
}

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { args: ['--nounixsocket'] } });
  connection = await mongoose
    .createConnection(mongo.getUri('code_upload_recovery_cli'), {
      autoIndex: false,
      autoCreate: false,
    })
    .asPromise();
}, 30_000);

afterAll(async () => {
  await connection?.close();
  await mongo?.stop();
});

beforeEach(async () => {
  await connection.dropDatabase();
});

it('prints usage for --help and rejects invalid flag combinations before connecting', async () => {
  const help = run(['--help'], { MONGO_URI: '' });
  expect(help.status).toBe(0);
  expect(help.stdout).toContain('--writers-paused');

  for (const badArgs of [
    ['--apply'],
    ['--apply', '--dry-run', '--writers-paused'],
    ['--tenant', 'acme', '--no-tenant'],
    ['--tenant', '   '],
    ['--user', 'invalid-id'],
    ['--file-id', ''],
    ['--batch-size', '0'],
    ['--limit', '-1'],
    ['--unknown'],
  ]) {
    const res = run(badArgs, { MONGO_URI: '' });
    expect(res.status).toBe(2);
    expect(res.stderr).toContain('Usage:');
  }
});

it('previews by default without creating indexes or leaking filenames, then applies with tenant isolation', async () => {
  const files = connection.db.collection('files');
  const userA = new mongoose.Types.ObjectId();
  const userB = new mongoose.Types.ObjectId();
  await files.insertMany([
    {
      user: userA,
      file_id: 'code-a',
      filename: 'PRIVATE_TENANT_A.csv',
      filepath: '/uploads/PRIVATE_TENANT_A.csv',
      type: 'text/csv',
      bytes: 42,
      source: 'local',
      context: 'agents',
      tenantId: 'tenant-a',
      metadata: { codeDestination: true },
      storageOperations: { provisioning: ['claim-a'] },
    },
    {
      user: userA,
      file_id: 'unclass-a',
      filename: 'PRIVATE_FIRST_TURN.csv',
      filepath: '/uploads/PRIVATE_FIRST_TURN.csv',
      type: 'text/csv',
      bytes: 42,
      source: 'local',
      context: 'message_attachment',
      tenantId: 'tenant-a',
      metadata: { destinationChosen: false },
      storageOperations: { provisioning: ['claim-u'] },
    },
    {
      user: userB,
      file_id: 'code-b',
      filename: 'PRIVATE_TENANT_B.csv',
      filepath: '/uploads/PRIVATE_TENANT_B.csv',
      type: 'text/csv',
      bytes: 42,
      source: 'local',
      context: 'agents',
      tenantId: 'tenant-b',
      metadata: { codeDestination: true },
      storageOperations: { provisioning: ['claim-b'] },
    },
  ]);

  const preview = run();
  expect(preview.status).toBe(0);
  expect(preview.stdout).not.toContain('PRIVATE_TENANT_A.csv');
  expect(preview.stdout).not.toContain('PRIVATE_FIRST_TURN.csv');
  const previewBody = JSON.parse(preview.stdout);
  expect(previewBody).toMatchObject({
    dryRun: true,
    tenantScope: 'all',
    matchedFiles: 3,
    resolvedFiles: 0,
    byClassification: { code: 2, unclassified: 1, search: 0 },
  });
  expect((await files.indexes()).map((index) => index.name)).toEqual(['_id_']);
  expect((await connection.db.listCollections().toArray()).map((item) => item.name)).toEqual([
    'files',
  ]);

  // Apply scoped to tenant-a with --include-unclassified: tenant-b stays untouched.
  const applied = run([
    '--tenant',
    'tenant-a',
    '--include-unclassified',
    '--apply',
    '--writers-paused',
  ]);
  expect(applied.status).toBe(0);
  expect(JSON.parse(applied.stdout)).toMatchObject({
    dryRun: false,
    tenantScope: 'tenant-a',
    matchedFiles: 2,
    resolvedFiles: 2,
    releasedClaims: 2,
    skipped: 0,
  });
  expect((await files.findOne({ file_id: 'code-a' }))?.storageOperations?.provisioning).toEqual([]);
  expect((await files.findOne({ file_id: 'unclass-a' }))?.storageOperations?.provisioning).toEqual(
    [],
  );
  expect((await files.findOne({ file_id: 'code-b' }))?.storageOperations?.provisioning).toEqual([
    'claim-b',
  ]);
});

it('exits 2 on malformed rows during apply and exits 1 with sanitized stderr when MONGO_URI is missing', async () => {
  const files = connection.db.collection('files');
  await files.insertOne({
    user: 'bad-user-id',
    file_id: 'corrupt-1',
    filepath: '/uploads/corrupt.csv',
    source: 'local',
    storageOperations: { provisioning: ['claim-bad'] },
  });

  const applyMalformed = run(['--apply', '--writers-paused']);
  expect(applyMalformed.status).toBe(2);
  expect(JSON.parse(applyMalformed.stdout)).toMatchObject({
    skippedMalformed: 1,
    resolvedFiles: 0,
  });

  const missingUri = run(['--dry-run'], { MONGO_URI: '' });
  expect(missingUri.status).toBe(1);
  expect(missingUri.stderr).toContain('Code upload recovery failed');
});

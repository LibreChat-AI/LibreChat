const path = require('node:path');
const { spawnSync } = require('node:child_process');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const root = path.resolve(__dirname, '../..');
let mongo;
let connection;

function run(...args) {
  return spawnSync(process.execPath, ['config/migrate-slack-workspaces.js', ...args], {
    cwd: root,
    env: {
      ...process.env,
      MONGO_URI: mongo.getUri('slack_workspaces_cli'),
      MONGO_AUTO_INDEX: 'true',
      MONGO_AUTO_CREATE: 'true',
    },
    encoding: 'utf8',
    timeout: 30_000,
  });
}

/** Every collection with its indexes and document count. */
async function snapshot() {
  const collections = await connection.db.listCollections().toArray();
  const entries = await Promise.all(
    collections.map(async ({ name }) => {
      const collection = connection.db.collection(name);
      const indexes = (await collection.indexes()).map((index) => index.name).sort();
      return [name, { indexes, documents: await collection.countDocuments() }];
    }),
  );
  return Object.fromEntries(entries);
}

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  connection = await mongoose
    .createConnection(mongo.getUri('slack_workspaces_cli'), {
      autoIndex: false,
      autoCreate: false,
    })
    .asPromise();
});

afterAll(async () => {
  await connection?.close();
  await mongo?.stop();
});

it('previews, refuses without the acknowledgement, then retires the index and can run again', async () => {
  const workspaces = connection.db.collection('slackworkspaces');
  const second = { appId: 'A1', teamId: 'T2', tenantId: 'org-a', status: 'active' };
  await workspaces.insertOne({ appId: 'A1', teamId: 'T1', tenantId: 'org-a', status: 'active' });
  await workspaces.createIndex(
    { appId: 1 },
    { unique: true, partialFilterExpression: { status: 'active' }, name: 'slack_active_app' },
  );
  await workspaces.createIndex({ teamId: 1 }, { name: 'custom_team' });
  const before = await snapshot();
  await expect(workspaces.insertOne({ ...second })).rejects.toMatchObject({ code: 11000 });

  const preview = run('--dry-run');
  expect(preview.status).toBe(0);
  expect(preview.stdout).toMatch(/dryRun: true.*legacyIndex: true.*backfilledOwners: 1/s);
  expect(await snapshot()).toEqual(before);

  const refused = run();
  expect(refused.status).toBe(1);
  expect(refused.stderr).toContain('--writers-upgraded');
  expect(await snapshot()).toEqual(before);

  const applied = run('--writers-upgraded');
  expect(applied.status).toBe(0);
  expect(applied.stdout).toMatch(/dryRun: false.*legacyIndex: false.*backfilledOwners: 1/s);
  const after = {
    slackworkspaces: { indexes: ['_id_', 'custom_team'], documents: 1 },
    slackinstallgenerations: { indexes: ['_id_', 'partition_1_appId_1'], documents: 1 },
  };
  expect(await snapshot()).toEqual(after);

  const again = run('--writers-upgraded');
  expect(again.status).toBe(0);
  expect(again.stdout).toMatch(/legacyIndex: false.*backfilledOwners: 0/s);
  expect(await snapshot()).toEqual(after);

  await workspaces.insertOne({ ...second });
  expect(await workspaces.countDocuments({ appId: 'A1', status: 'active' })).toBe(2);
}, 120_000);

const path = require('node:path');
const { once } = require('node:events');
const { spawn } = require('node:child_process');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const root = path.resolve(__dirname, '../..');
let mongo;
let connection;

/** Not `spawnSync`: the test database stops once nobody reads what it logs. */
async function run() {
  const child = spawn(process.execPath, ['config/build-missing-indexes.js'], {
    cwd: root,
    env: {
      ...process.env,
      MONGO_URI: `${mongo.getUri('indexes_cli')}?readPreference=secondaryPreferred`,
      MONGO_AUTO_INDEX: '',
      MONGO_AUTO_CREATE: '',
      USE_REDIS: 'false',
    },
  });
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  child.stderr.on('data', (chunk) => (output += chunk));
  const [status] = await once(child, 'close');
  return { status, output };
}

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  connection = await mongoose
    .createConnection(mongo.getUri('indexes_cli'), { autoIndex: false, autoCreate: false })
    .asPromise();
});

afterAll(async () => {
  await connection?.close();
  await mongo?.stop();
});

it('builds what it can, names what duplicates hold up, and finishes on the next run', async () => {
  const users = connection.db.collection('users');
  const names = async (name) =>
    (await connection.db.collection(name).indexes()).map((index) => index.name);
  await users.insertMany([{ email: 'a@example.com' }, { email: 'a@example.com' }]);

  const first = await run();
  expect(first.output).toContain('the index email_1_tenantId_1 was not built');
  expect(first.output).toContain('email, tenantId');
  expect(first.output).not.toContain('a@example.com');
  expect(first.status).toBe(1);
  expect(await names('messages')).toContain('messageId_1_user_1_tenantId_1');
  expect(await names('logs')).toEqual(['_id_', 'key_1', 'expiresAt_1']);

  await users.deleteOne({ email: 'a@example.com' });
  const second = await run();
  expect(second.output).toContain('Done: 1 built, 0 not built');
  expect(second.status).toBe(0);
  expect(await names('users')).toContain('email_1_tenantId_1');

  expect((await run()).output).toContain('No index is missing');
}, 180_000);

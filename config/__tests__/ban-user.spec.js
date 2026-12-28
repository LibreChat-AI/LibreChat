const path = require('node:path');
const { spawn } = require('node:child_process');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { CacheKeys } = require('librechat-data-provider');

const root = path.resolve(__dirname, '../..');
const email = 'shared@example.com';
let mongo;
let db;

/** Runs the script the way an operator does and returns its exit code and output. */
const banUser = (args, env) =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['config/ban-user.js', ...args], {
      cwd: root,
      env: {
        ...process.env,
        MONGO_URI: mongo.getUri('ban_user_cli'),
        USE_REDIS: 'false',
        LOG_TO_FILE: 'false',
        BAN_VIOLATIONS: 'true',
        BAN_INTERVAL: '30',
        TENANT_ISOLATION_STRICT: 'true',
        ...env,
      },
      timeout: 30_000,
      killSignal: 'SIGKILL',
    });
    let output = '';
    child.stdout.on('data', (chunk) => (output += chunk));
    child.stderr.on('data', (chunk) => (output += chunk));
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, output }));
  });

const stored = async () => {
  const [users, bans, sessions] = await Promise.all([
    db.collection('users').find().toArray(),
    db.collection('logs').find({}).toArray(),
    db.collection('sessions').countDocuments(),
  ]);
  const banned = users.filter((user) =>
    bans.some((ban) => ban.key === `${CacheKeys.BANS}:${user._id}`),
  );
  return { banned: banned.length, records: bans.length, sessions };
};

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  const connection = await mongoose.createConnection(mongo.getUri('ban_user_cli')).asPromise();
  db = connection.db;
}, 60_000);

afterAll(async () => {
  await db?.client.close();
  await mongo?.stop();
});

beforeEach(async () => {
  await Promise.all(
    ['users', 'logs', 'sessions'].map((name) => db.collection(name).deleteMany({})),
  );
  for (const tenantId of ['a', 'b']) {
    const { insertedId } = await db.collection('users').insertOne({ email, tenantId });
    await db
      .collection('sessions')
      .insertOne({ user: insertedId, tenantId, refreshTokenHash: tenantId });
  }
});

it('stores the ban of every account with the email and ends their sessions', async () => {
  const result = await banUser([email, '600000']);

  expect(result.status).toBe(0);
  await expect(stored()).resolves.toEqual({ banned: 2, records: 2, sessions: 0 });
}, 60_000);

it.each([
  ['banning is off', [email, '600000'], { BAN_VIOLATIONS: 'false' }, 'BAN_VIOLATIONS'],
  ['the duration has a unit', [email, '2h'], {}, 'Invalid duration'],
  ['the unit is a second argument', [email, '10', 'min'], {}, 'Too many arguments'],
  ['the email is empty', ['', '600000'], {}, 'Invalid email'],
  ['no account has the email', ['nobody@example.com', '600000'], {}, 'No user with that email'],
])(
  'ends with 1 and changes nothing when %s',
  async (_case, args, env, message) => {
    const result = await banUser(args, env);

    expect(result.status).toBe(1);
    expect(result.output).toContain(message);
    await expect(stored()).resolves.toEqual({ banned: 0, records: 0, sessions: 2 });
  },
  60_000,
);

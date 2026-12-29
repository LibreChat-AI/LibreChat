/**
 * Creates the database logins of docker-compose.agent-host.yml and brings their passwords and
 * rights up to date. It runs in the LibreChat image, so that the process that executes agent runs
 * gets the rights its own release needs. All logins live in `admin`.
 */
const { MongoClient } = require('mongoose').mongo;
const { cleanMongoUri } = require('@librechat/data-schemas');
const { createRunPrivileges } = require('@librechat/api');

const DATABASE = 'LibreChat';
const RUN_ROLE = 'agent-host';
const VIEW_ROLE = 'run-users-view';

const ROLES = {
  [RUN_ROLE]: createRunPrivileges(DATABASE),
  /* The web process brings the view up to date that the run process reads users through. */
  [VIEW_ROLE]: [{ resource: { db: DATABASE, collection: 'run_users' }, actions: ['collMod'] }],
};

const LOGINS = [
  { user: 'root', variable: 'MONGO_ROOT_PASSWORD', roles: ['root'] },
  {
    user: 'librechat',
    variable: 'MONGO_APP_PASSWORD',
    roles: [{ role: 'readWrite', db: DATABASE }, VIEW_ROLE],
  },
  { user: 'agent-host', variable: 'MONGO_AGENT_HOST_PASSWORD', roles: [RUN_ROLE] },
];

const AUTHENTICATION_FAILED = 18;

/* They become part of a connection string, where other characters would have to be escaped. */
function readLogins() {
  const logins = LOGINS.map(({ variable, ...login }) => {
    const pwd = process.env[variable] ?? '';
    if (!/^[A-Za-z0-9_-]{16,}$/.test(pwd)) {
      throw new Error(`${variable} needs 16 or more letters, digits, "_" or "-"`);
    }
    return { ...login, pwd };
  });
  if (new Set(logins.map(({ pwd }) => pwd)).size < logins.length) {
    throw new Error('Each MongoDB login needs a password of its own');
  }
  return logins;
}

const uri = cleanMongoUri(`mongodb://${process.env.MONGO_ADDRESS ?? '127.0.0.1:27017'}/admin`);
const connect = (auth) =>
  new MongoClient(uri, {
    auth,
    directConnection: true,
    serverSelectionTimeoutMS: 10000,
  }).connect();

async function connectAsRoot({ user, pwd, roles }) {
  const auth = { username: user, password: pwd };
  try {
    return await connect(auth);
  } catch (error) {
    if (error.code !== AUTHENTICATION_FAILED) throw error;
  }
  const guest = await connect();
  try {
    /* Allowed without a login only from this address, and only while there is no login at all. */
    await guest.db().command({ createUser: user, pwd, roles });
  } catch {
    throw new Error('MONGO_ROOT_PASSWORD is not the one that this database was set up with');
  } finally {
    await guest.close();
  }
  return connect(auth);
}

async function setUp() {
  const [root, ...others] = readLogins();
  const client = await connectAsRoot(root);
  const db = client.db();
  for (const [role, privileges] of Object.entries(ROLES)) {
    const { roles } = await db.command({ rolesInfo: role });
    const command = roles.length ? 'updateRole' : 'createRole';
    await db.command({ [command]: role, privileges, roles: [] });
  }
  for (const { user, ...login } of others) {
    const { users } = await db.command({ usersInfo: user });
    await db.command({ [users.length ? 'updateUser' : 'createUser']: user, ...login });
  }
  await client.close();
}

setUp().then(
  () => {
    console.log('MongoDB logins are ready');
    process.exit(0);
  },
  (error) => {
    console.error(error.message);
    process.exit(1);
  },
);

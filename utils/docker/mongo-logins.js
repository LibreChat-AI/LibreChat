/* global connect */

/** The databases' owner, then one login for each LibreChat process. All live in `admin`. */
const LOGINS = [
  { user: 'root', variable: 'MONGO_ROOT_PASSWORD', roles: ['root'] },
  {
    user: 'librechat',
    variable: 'MONGO_APP_PASSWORD',
    roles: [{ role: 'readWrite', db: 'LibreChat' }],
  },
  {
    user: 'agent-host',
    variable: 'MONGO_AGENT_HOST_PASSWORD',
    roles: [{ role: 'readWrite', db: 'LibreChat' }],
  },
];

/* They become part of a connection string, where other characters would have to be escaped. */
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

const [root, ...others] = logins;
const db = connect(`mongodb://${process.env.MONGO_ADDRESS ?? '127.0.0.1:27017'}/admin`);
try {
  db.auth(root.user, root.pwd);
} catch {
  try {
    /* Allowed without a login only from this address, and only while there is no login at all. */
    db.createUser(root);
  } catch {
    throw new Error('MONGO_ROOT_PASSWORD is not the one that this database was set up with');
  }
  db.auth(root.user, root.pwd);
}
for (const { user, ...login } of others) {
  if (db.getUser(user)) db.updateUser(user, login);
  else db.createUser({ user, ...login });
}
print('MongoDB logins are ready');

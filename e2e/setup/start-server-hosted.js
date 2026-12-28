/**
 * Starts LibreChat with agent runs in a process of their own (`endpoints.agents.host`), the way
 * docs/agent-host.md sets it up: each process has its own MongoDB login, and the run process gets
 * none of the web process's secrets.
 *
 * A control server lets a spec end and start each process: `/stop/<name>`, `/kill/<name>` and
 * `/start/<name>`, where the name is `web` or `host`. The first two answer once the process has
 * ended, the last once it is ready. Its root answers once both are.
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { reserveWebSecrets } = require('@librechat/api/credentials');
const { createFolder, stopMongo } = require('./mongo');

const root = path.resolve(__dirname, '../..');
const files = path.join(root, 'e2e/.generated/hosted');
const logs = path.join(root, 'e2e/specs/.test-results/hosted');
const WEB_PORT = new URL(process.env.E2E_BASE_URL).port;
const HOST_PORT = process.env.E2E_AGENT_HOST_PORT;
const CONTROL_PORT = process.env.E2E_HOSTED_CONTROL_PORT;
const READY_TIMEOUT_MS = 180_000;
const windows = process.platform === 'win32';

const reserved = {};
reserveWebSecrets(reserved);

/** What a real run process does not have either. With one of these set, it may refuse to start. */
const WEB_ONLY = new Set([
  ...Object.keys(reserved),
  'CREDS_KEY',
  'CREDS_IV',
  'JWT_SECRET',
  'JWT_REFRESH_SECRET',
  'CREDS_KEY_PREVIOUS',
  'E2E_CODE_BRIDGE_ADMIN_TOKEN',
  'CODE_BRIDGE_ADMIN_TOKEN',
  'E2E_EVENTS_CLIENT_SECRET',
  'E2E_EVENTS_WEBHOOK_SECRET',
  'E2E_EVENTS_APP_KEY',
]);

const secret = () => crypto.randomBytes(32).toString('hex');
const passwords = {
  MONGO_ROOT_PASSWORD: secret(),
  MONGO_APP_PASSWORD: secret(),
  MONGO_AGENT_HOST_PASSWORD: secret(),
};

/** The process of each name, with what it takes to start it. */
const apps = {};
let mongo;

const running = ({ child }) => child != null && child.exitCode == null && child.signalCode == null;

function launch(name) {
  const app = apps[name];
  const log = fs.openSync(path.join(logs, `${name}.log`), 'a');
  /** Windows ends a process on any signal, so there a normal stop is asked for over IPC. */
  const child = spawn(
    process.execPath,
    [...(windows ? ['--require', path.join(__dirname, 'graceful.cjs')] : []), app.script],
    {
      cwd: root,
      env: app.env,
      stdio: ['ignore', log, log, ...(windows ? ['ipc'] : [])],
      windowsHide: true,
    },
  );
  fs.closeSync(log);
  app.child = child;
  child.once('exit', (code, signal) => console.log(`[hosted] ${name} ended: ${signal ?? code}`));
}

async function ready(name) {
  const app = apps[name];
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (!running(app)) throw new Error(`The ${name} process ended before it was ready`);
    const response = await fetch(`http://127.0.0.1:${app.port}/readyz`).catch(() => undefined);
    if (response?.ok) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`The ${name} process was not ready in time`);
}

async function start(name) {
  if (!running(apps[name])) launch(name);
  await ready(name);
}

async function end(name, force) {
  const app = apps[name];
  if (!running(app)) return;
  const exited = new Promise((resolve) => app.child.once('exit', resolve));
  if (!force && windows) app.child.send('stop');
  else app.child.kill(force ? 'SIGKILL' : 'SIGTERM');
  await exited;
}

const verbs = {
  start,
  stop: (name) => end(name, false),
  kill: (name) => end(name, true),
};

function control() {
  let up = false;
  const server = http.createServer(async (req, res) => {
    const [, verb, name] = req.url.split('/');
    if (verb === '') {
      res.writeHead(up ? 200 : 503).end();
      return;
    }
    if (!Object.hasOwn(verbs, verb) || !Object.hasOwn(apps, name)) {
      res.writeHead(404).end();
      return;
    }
    try {
      await verbs[verb](name);
      res.writeHead(204).end();
    } catch (error) {
      res.writeHead(500).end(error.message);
    }
  });
  server.listen(CONTROL_PORT, '127.0.0.1');
  return () => {
    up = true;
  };
}

/** Starts MongoDB with a login for each process and returns their addresses. */
async function startMongo() {
  mongo = await MongoMemoryServer.create({
    instance: { dbPath: await createFolder(), ip: '127.0.0.1', launchTimeout: 60_000 },
    auth: { enable: true, customRootName: 'root', customRootPwd: passwords.MONGO_ROOT_PASSWORD },
  });
  const address = `127.0.0.1:${new URL(mongo.getUri()).port}`;
  const logins = spawnSync(process.execPath, ['config/agent-host-logins.js'], {
    cwd: root,
    env: { ...process.env, ...passwords, MONGO_ADDRESS: address },
    encoding: 'utf8',
  });
  if (logins.status !== 0) throw new Error(`Could not create the logins: ${logins.stderr}`);
  const uri = (user, password) =>
    `mongodb://${user}:${password}@${address}/LibreChat?authSource=admin`;
  return {
    web: uri('librechat', passwords.MONGO_APP_PASSWORD),
    host: uri('agent-host', passwords.MONGO_AGENT_HOST_PASSWORD),
  };
}

/** A copy of the run's config that names the run process. */
function writeConfig() {
  const tokenFile = path.join(files, 'token');
  fs.writeFileSync(tokenFile, secret());
  const host = JSON.stringify({
    url: `http://127.0.0.1:${HOST_PORT}`,
    webUrl: `http://127.0.0.1:${WEB_PORT}`,
    tokenFile,
  });
  const template = fs.readFileSync(process.env.CONFIG_PATH, 'utf8').replaceAll('\r\n', '\n');
  const config = template.replace('\n  agents:\n', `\n  agents:\n    host: ${host}\n`);
  if (config === template) throw new Error('The config has no `agents` endpoint to add `host` to');
  const file = path.join(files, 'librechat.yaml');
  fs.writeFileSync(file, config);
  return file;
}

async function main() {
  fs.mkdirSync(files, { recursive: true });
  fs.mkdirSync(logs, { recursive: true });
  const open = control();
  const uris = await startMongo();
  const env = {
    ...process.env,
    HOST: '127.0.0.1',
    CONFIG_PATH: writeConfig(),
    E2E_USE_MEMORY_MONGO: 'false',
    AGENT_SIGNING_KEY: secret(),
  };
  const empty = path.join(files, 'empty.env');
  fs.writeFileSync(empty, '');
  apps.web = {
    port: WEB_PORT,
    script: path.join(__dirname, 'start-server.js'),
    env: {
      ...env,
      PORT: WEB_PORT,
      MONGO_URI: uris.web,
      LIBRECHAT_LOG_DIR: path.join(logs, 'web'),
    },
  };
  apps.host = {
    port: HOST_PORT,
    script: 'api/server/agent-host.js',
    env: {
      ...Object.fromEntries(
        Object.entries(env).filter(
          ([name]) => !WEB_ONLY.has(name) && !/^(OPENID_|ALLOW_SOCIAL_)/.test(name),
        ),
      ),
      PORT: HOST_PORT,
      MONGO_URI: uris.host,
      LIBRECHAT_ENV_PATH: empty,
      LIBRECHAT_LOG_DIR: path.join(logs, 'host'),
      /** librechat.yaml names this one, so it needs a value here too, but never the real one. */
      E2E_EVENTS_CLIENT_SECRET: 'web-process-only',
    },
  };
  /** The run process waits by itself until the web process has set up the database. */
  await Promise.all(Object.keys(apps).map(start));
  open();
  console.log('[hosted] Both processes are ready');
}

async function shutdown(code) {
  await Promise.all(Object.keys(apps).map((name) => end(name, true)));
  if (mongo) await stopMongo(mongo);
  process.exit(code);
}

process.once('SIGTERM', () => shutdown(0));
process.once('SIGINT', () => shutdown(0));

main().catch((error) => {
  console.error('[hosted] Failed to start:', error);
  return shutdown(1);
});

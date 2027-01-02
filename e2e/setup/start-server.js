const fs = require('fs');
const { cleanMongoUri } = require('@librechat/data-schemas');
const http = require('http');
const net = require('net');
const path = require('path');
require('dotenv').config();
const { createFolder, stopMongo } = require('./mongo');

const DEFAULT_MONGO_URI = 'mongodb://127.0.0.1:27017/LibreChat-e2e';
const DEFAULT_RUNTIME_ENV_PATH = path.resolve(__dirname, '../specs/.test-results/runtime-env.json');
/** A loaded machine can take most of a minute. Below the 3 minutes that a golden server gets. */
const STREAMS_TIMEOUT_MS = 150_000;
const REDIS_PING_TIMEOUT_MS = 10_000;
let mongoServer;
let mongoServerPromise;
let mongoStopped = false;
let scheduleTickServer;

function decodeMongoValue(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function getMongoScheme(uri) {
  const schemeEnd = uri.indexOf('://');
  return schemeEnd === -1 ? '' : uri.slice(0, schemeEnd).toLowerCase();
}

function getMongoAuthority(uri) {
  const schemeEnd = uri.indexOf('://');
  if (schemeEnd === -1) {
    return '';
  }

  const withoutScheme = uri.slice(schemeEnd + 3);
  return withoutScheme.split(/[/?#]/, 1)[0];
}

function getMongoDbName(uri) {
  const schemeEnd = uri.indexOf('://');
  if (schemeEnd === -1) {
    return 'LibreChat-e2e';
  }

  const withoutScheme = uri.slice(schemeEnd + 3);
  const pathStart = withoutScheme.indexOf('/');
  if (pathStart === -1) {
    return 'LibreChat-e2e';
  }

  const pathname = withoutScheme.slice(pathStart + 1).split(/[?#]/, 1)[0];
  const dbName = pathname.split('/', 1)[0];
  return dbName ? decodeMongoValue(dbName) : 'LibreChat-e2e';
}

function normalizeMongoPort(port) {
  const parsed = Number(port);
  return Number.isInteger(parsed) && parsed > 0 && parsed <= 65535 ? parsed : 27017;
}

function parseMongoHost(hostEntry) {
  if (!hostEntry) {
    return null;
  }

  if (hostEntry.startsWith('[')) {
    const hostEnd = hostEntry.indexOf(']');
    if (hostEnd === -1) {
      return null;
    }

    const host = hostEntry.slice(1, hostEnd);
    const port = hostEntry[hostEnd + 1] === ':' ? hostEntry.slice(hostEnd + 2) : '';
    return { host, port: normalizeMongoPort(port) };
  }

  const [host, port] = hostEntry.split(':');
  return host ? { host, port: normalizeMongoPort(port) } : null;
}

function parseMongoUri(uri) {
  const scheme = getMongoScheme(uri);
  const authority = getMongoAuthority(uri);
  const hosts = authority
    .slice(authority.lastIndexOf('@') + 1)
    .split(',')
    .filter(Boolean);
  const parsedHost =
    scheme === 'mongodb+srv' || hosts.length !== 1 ? null : parseMongoHost(hosts[0]);

  return {
    dbName: getMongoDbName(uri),
    host: parsedHost?.host ?? '',
    port: parsedHost?.port ?? 27017,
    canProbe: Boolean(parsedHost),
  };
}

function isLocalHost(host) {
  return host === 'localhost' || host === '127.0.0.1' || host === '::1';
}

async function canConnect(host, port) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    const done = (result) => {
      socket.destroy();
      resolve(result);
    };

    socket.setTimeout(500);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

function withDbName(uri, dbName) {
  const parsed = new URL(uri);
  parsed.pathname = `/${dbName}`;
  return parsed.toString();
}

function writeRuntimeEnv(extra = {}) {
  const runtimeEnvPath = process.env.E2E_RUNTIME_ENV_PATH || DEFAULT_RUNTIME_ENV_PATH;
  fs.mkdirSync(path.dirname(runtimeEnvPath), { recursive: true });
  fs.writeFileSync(
    runtimeEnvPath,
    JSON.stringify({ MONGO_URI: process.env.MONGO_URI, ...extra }, null, 2),
  );
}

async function maybeStartMemoryMongo() {
  const mongoUri = cleanMongoUri(process.env.MONGO_URI ?? DEFAULT_MONGO_URI);
  const mode = process.env.E2E_USE_MEMORY_MONGO ?? 'auto';

  if (mode === 'false') {
    process.env.MONGO_URI = mongoUri;
    writeRuntimeEnv();
    return;
  }

  const { dbName, host, port, canProbe } = parseMongoUri(mongoUri);
  if (mode === 'auto' && (!canProbe || !isLocalHost(host) || (await canConnect(host, port)))) {
    process.env.MONGO_URI = mongoUri;
    writeRuntimeEnv();
    return;
  }

  const { isShutdownInProgress, registerShutdownTask } = require('@librechat/api');
  if (isShutdownInProgress()) {
    return;
  }

  mongoStopped = false;
  registerShutdownTask(
    'e2e memory MongoDB',
    async () => {
      const pending = mongoServerPromise;
      const created = pending ? await pending.catch(() => undefined) : undefined;
      const instance = mongoServer ?? created;
      mongoServer = undefined;
      mongoStopped = true;
      if (instance) {
        await stopMongo(instance);
      }
    },
    { phase: 'post-drain', priority: -1000 },
  );

  const { MongoMemoryServer } = require('mongodb-memory-server');
  const pendingMongo = createFolder().then((dbPath) =>
    MongoMemoryServer.create({
      instance: {
        dbName,
        dbPath,
        ip: '127.0.0.1',
      },
    }),
  );
  mongoServerPromise = pendingMongo;
  try {
    const created = await pendingMongo;
    if (!mongoStopped) {
      mongoServer = created;
    }
  } finally {
    if (mongoServerPromise === pendingMongo) {
      mongoServerPromise = undefined;
    }
  }
  if (isShutdownInProgress()) {
    return;
  }
  process.env.MONGO_URI = withDbName(mongoServer.getUri(), dbName);
  writeRuntimeEnv();
  console.log(`[e2e] Started memory MongoDB at ${process.env.MONGO_URI}`);
}

function closeHttpServer(server) {
  return new Promise((resolve, reject) => {
    if (!server || !server.listening) {
      resolve();
      return;
    }
    server.close((err) => {
      if (!err || err.code === 'ERR_SERVER_NOT_RUNNING') {
        resolve();
        return;
      }
      reject(err);
    });
    server.closeIdleConnections?.();
  });
}

// Drive the app's own engine pass without changing its timer or exposing a production route.
async function exposeScheduleTick() {
  if (process.env.NODE_ENV !== 'CI' || process.env.E2E_SCHEDULE_TICK !== 'true') return;
  const { isShutdownInProgress, registerShutdownTask } = require('@librechat/api');
  if (isShutdownInProgress()) return;
  const api = path.resolve(__dirname, '../../api');
  // The server registers `~` from api/package.json; doing that here too would make it join an
  // already-absolute target onto the base on Windows, so only add the alias itself.
  require('module-alias').addAlias('~', api);
  const schedules = require(path.join(api, 'server/services/Schedules'));
  const initialize = schedules.initializeScheduleEngine;
  let engine;
  schedules.initializeScheduleEngine = async (...args) => {
    engine = await initialize(...args);
    return engine;
  };

  const tickServer = http.createServer(async (req, res) => {
    if (req.method !== 'POST' || (req.url !== '/tick' && req.url !== '/reconcile')) {
      res.writeHead(404).end();
      return;
    }
    if (!engine) {
      res.writeHead(503).end();
      return;
    }
    try {
      await (req.url === '/tick' ? engine.runTick() : engine.reconcile());
      res.writeHead(204).end();
    } catch (error) {
      console.error('[e2e] Schedule tick failed:', error);
      res.writeHead(500).end();
    }
  });
  scheduleTickServer = tickServer;
  registerShutdownTask(
    'e2e schedule tick server',
    async () => {
      if (scheduleTickServer) {
        const serverToClose = scheduleTickServer;
        scheduleTickServer = undefined;
        await closeHttpServer(serverToClose);
      }
    },
    { phase: 'pre-drain', priority: 100 },
  );
  await new Promise((resolve, reject) => {
    tickServer.once('error', reject);
    tickServer.listen(0, '127.0.0.1', resolve);
  });
  if (isShutdownInProgress()) {
    if (scheduleTickServer === tickServer) {
      scheduleTickServer = undefined;
    }
    await closeHttpServer(tickServer);
    return;
  }
  writeRuntimeEnv({ scheduleTickPort: tickServer.address().port });
}

async function requireRedisStreams() {
  if (process.env.E2E_REQUIRE_REDIS_STREAMS !== 'true') {
    return;
  }
  const { ioredisClient } = require('@librechat/api');
  if (!ioredisClient) {
    throw new Error('[e2e] Redis stream mode was required but no Redis client was configured');
  }
  let timeout;
  try {
    await Promise.race([
      ioredisClient.ping(),
      new Promise((_, reject) => {
        timeout = setTimeout(
          () => reject(new Error(`[e2e] Redis did not respond within ${REDIS_PING_TIMEOUT_MS}ms`)),
          REDIS_PING_TIMEOUT_MS,
        );
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}

/** Notes when the app chooses its generation streams. Called before the app is loaded. */
function watchStreams() {
  if (process.env.E2E_REQUIRE_REDIS_STREAMS !== 'true') {
    return;
  }
  const { GenerationJobManager } = require('@librechat/api');
  const configure = GenerationJobManager.configure.bind(GenerationJobManager);
  const streams = { configured: false };
  GenerationJobManager.configure = (services) => {
    configure(services);
    streams.configured = true;
  };
  return streams;
}

async function verifyRedisStreams(streams) {
  if (!streams) {
    return;
  }
  const { GenerationJobManager, isShutdownInProgress } = require('@librechat/api');
  const deadline = Date.now() + STREAMS_TIMEOUT_MS;
  while (!streams.configured) {
    if (isShutdownInProgress()) {
      return;
    }
    if (Date.now() >= deadline) {
      const seconds = STREAMS_TIMEOUT_MS / 1000;
      throw new Error(
        `[e2e] Waited ${seconds} seconds for the app to configure its generation streams`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if (!GenerationJobManager.isRedis) {
    throw new Error('[e2e] Redis stream mode was required but the server fell back to memory');
  }
  console.log('[e2e] Verified Redis-backed generation streams');
}

function gateFixedChatClaims() {
  if (process.env.E2E_FIXED_CHAT_RACE !== 'true') return;
  const { GenerationJobManager } = require('@librechat/api');
  const claim = GenerationJobManager.claimConversation.bind(GenerationJobManager);
  GenerationJobManager.claimConversation = async (user, conversation, fixed, destination) => {
    if (!/^[a-f0-9-]{36}$/.test(conversation)) return claim(user, conversation, fixed, destination);
    const gate = path.resolve(__dirname, '../.generated', `fixed-chat-admission-${conversation}`);
    if (!fs.existsSync(`${gate}.armed`) || fs.existsSync(`${gate}.start`)) {
      return claim(user, conversation, fixed, destination);
    }
    fs.writeFileSync(`${gate}.${fixed ? 'fixed' : 'ordinary'}`, process.env.E2E_REPLICA_INDEX);
    const deadline = Date.now() + 20_000;
    while (!fs.existsSync(`${gate}.start`)) {
      if (Date.now() >= deadline) throw new Error('Fixed chat admission gate timed out');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return claim(user, conversation, fixed, destination);
  };
}

/**
 * Global setup signs in once and saves that refresh cookie into `storageState`, which every test
 * loads. Inject the sessionless refresh dependency here so the running app never skips session
 * checks based on `NODE_ENV=CI`.
 */
function allowReusableStorageState() {
  if (process.env.NODE_ENV !== 'CI') {
    return;
  }
  const api = require('@librechat/api');
  if (
    typeof api.createLocalRefreshHandler !== 'function' ||
    api.createLocalRefreshHandler._e2eSessionless
  ) {
    return;
  }
  const createLocalRefreshHandler = api.createLocalRefreshHandler;
  const apiRoot = path.resolve(__dirname, '../../api');
  require('module-alias').addAlias('~', apiRoot);
  const wrapped = (deps) => {
    const { setAuthTokens } = require(path.join(apiRoot, 'server/services/AuthService'));
    return createLocalRefreshHandler({ ...deps, setAuthTokens, skipSessionCheck: true });
  };
  wrapped._e2eSessionless = true;
  api.createLocalRefreshHandler = wrapped;
}

function startServer() {
  const {
    setupGracefulShutdown,
    runFailureShutdown,
    isShutdownInProgress,
  } = require('@librechat/api');
  setupGracefulShutdown();
  return maybeStartMemoryMongo()
    .then(() => {
      if (isShutdownInProgress()) return;
      return requireRedisStreams();
    })
    .then(() => {
      if (isShutdownInProgress()) return;
      return exposeScheduleTick();
    })
    .then(async () => {
      if (isShutdownInProgress()) return;
      gateFixedChatClaims();
      allowReusableStorageState();
      const streams = watchStreams();
      require(path.resolve(__dirname, '../../api/server/index.js'));
      await verifyRedisStreams(streams);
    })
    .catch(async (error) => {
      console.error('[e2e] Failed to start test server:', error);
      await runFailureShutdown();
      process.exit(1);
    });
}

if (require.main === module) {
  startServer();
}

module.exports = {
  parseMongoUri,
  startServer,
};

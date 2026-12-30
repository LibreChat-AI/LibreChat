import { logger, cleanMongoUri, mongoQueryStart } from '@librechat/data-schemas';
import { optionalEnabled } from '~/utils/common';

/** Applied when `MONGO_MAX_IDLE_TIME_MS` is unset or invalid and the URI does not set `maxIdleTimeMS`. */
export const DEFAULT_MAX_IDLE_TIME_MS = 60000;

const LISTENERS_ATTACHED = Symbol.for('librechat.mongoConnectionListeners.attached');

export interface MongoConnectionOptions {
  bufferCommands: boolean;
  maxIdleTimeMS?: number;
  heartbeatFrequencyMS?: number;
  maxPoolSize?: number;
  minPoolSize?: number;
  maxConnecting?: number;
  waitQueueTimeoutMS?: number;
  autoIndex?: boolean;
  autoCreate?: boolean;
  /** Has the driver report every command. Large results are then decoded twice. */
  monitorCommands?: boolean;
}

export interface MongoConnectionLike {
  readonly readyState: number;
  readonly config?: { autoCreate?: boolean; autoIndex?: boolean };
  readonly models?: Readonly<
    Record<
      string,
      {
        schema: { options: { autoCreate?: boolean | null } };
        createCollection(): Promise<unknown>;
        init(): Promise<unknown>;
        /** Mongoose's memo of `init()`, which every explicit index build waits for. */
        $init?: Promise<unknown>;
      }
    >
  >;
  set?(key: 'autoIndex', value: boolean): unknown;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
}

export interface MongooseLike<TConn extends MongoConnectionLike = MongoConnectionLike> {
  connection: TConn;
  set(key: string, value: unknown): unknown;
  connect(uri: string, options: MongoConnectionOptions): Promise<{ connection: TConn }>;
}

export interface MongoConnectionCache<TConn extends MongoConnectionLike = MongoConnectionLike> {
  conn: TConn | null;
  promise: Promise<TConn> | null;
}

export interface MongoConnectorConfig<TConn extends MongoConnectionLike = MongoConnectionLike> {
  mongoose: MongooseLike<TConn>;
  uri: string | undefined;
  env?: NodeJS.ProcessEnv;
  cacheHost?: { mongoose?: MongoConnectionCache<TConn> };
}

/**
 * Parses a non-negative integer from an environment variable string.
 * Respects explicit `"0"` while rejecting negative values, floats, trailing
 * non-digits (such as `"60s"`), and unsafe integers.
 */
export function parseNonNegativeInt(value: string | undefined): number | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) {
    return undefined;
  }
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function parsePositiveInt(value: string | undefined): number | undefined {
  const parsed = parseNonNegativeInt(value);
  return parsed !== undefined && parsed > 0 ? parsed : undefined;
}

/**
 * Checks whether a MongoDB connection URI already defines a non-empty query
 * parameter (case-insensitive). Parses the query segment directly so multi-host
 * URIs (`mongodb://host1,host2/db?...`) are handled without `new URL()`.
 */
function uriHasQueryParam(uri: string | undefined, paramName: string): boolean {
  if (!uri) {
    return false;
  }
  const queryStart = mongoQueryStart(uri);
  if (queryStart === -1) {
    return false;
  }
  const hashStart = uri.indexOf('#', queryStart);
  const query = hashStart === -1 ? uri.slice(queryStart + 1) : uri.slice(queryStart + 1, hashStart);
  const target = paramName.toLowerCase();
  for (const [key, value] of new URLSearchParams(query)) {
    if (key.toLowerCase() === target && value.trim() !== '') {
      return true;
    }
  }
  return false;
}

/**
 * Builds MongoDB driver connection options from environment variables.
 * Pure function with no I/O so defaults and overrides can be unit tested directly.
 *
 * All `MONGO_*` connection options (including `MONGO_MAX_IDLE_TIME_MS` and
 * `MONGO_HEARTBEAT_FREQUENCY_MS`) are intentionally env-only rather than
 * `configSchema` (`librechat.yaml`) fields: `connectDb()` runs during server
 * bootstrap (`api/server/index.js`, `api/server/experimental.js`) before
 * `getAppConfig()` loads `librechat.yaml` and DB-backed config overrides, and
 * standalone CLI/E2E scripts (`config/connect.js`, `api/recover-skill-upload.js`,
 * `e2e/setup/cleanupUser.ts`) connect without loading app config.
 */
export function buildMongoConnectionOptions(
  env: NodeJS.ProcessEnv = process.env,
  uri: string | undefined = env.MONGO_URI,
): MongoConnectionOptions {
  const maxPoolSize = parsePositiveInt(env.MONGO_MAX_POOL_SIZE);
  const minPoolSize = parsePositiveInt(env.MONGO_MIN_POOL_SIZE);
  const maxConnecting = parsePositiveInt(env.MONGO_MAX_CONNECTING);
  const waitQueueTimeoutMS = parsePositiveInt(env.MONGO_WAIT_QUEUE_TIMEOUT_MS);
  const heartbeatFrequencyMS = parsePositiveInt(env.MONGO_HEARTBEAT_FREQUENCY_MS);

  const parsedMaxIdleTimeMS = parseNonNegativeInt(env.MONGO_MAX_IDLE_TIME_MS);
  let maxIdleTimeMS: number | undefined;
  if (parsedMaxIdleTimeMS !== undefined) {
    maxIdleTimeMS = parsedMaxIdleTimeMS;
  } else if (!uriHasQueryParam(uri, 'maxIdleTimeMS')) {
    maxIdleTimeMS = DEFAULT_MAX_IDLE_TIME_MS;
  }

  const autoIndex = optionalEnabled(env.MONGO_AUTO_INDEX);
  const autoCreate = optionalEnabled(env.MONGO_AUTO_CREATE);

  return {
    bufferCommands: false,
    ...(maxIdleTimeMS !== undefined ? { maxIdleTimeMS } : {}),
    ...(heartbeatFrequencyMS !== undefined ? { heartbeatFrequencyMS } : {}),
    ...(maxPoolSize !== undefined ? { maxPoolSize } : {}),
    ...(minPoolSize !== undefined ? { minPoolSize } : {}),
    ...(maxConnecting !== undefined ? { maxConnecting } : {}),
    ...(waitQueueTimeoutMS !== undefined ? { waitQueueTimeoutMS } : {}),
    ...(autoIndex !== undefined ? { autoIndex } : {}),
    ...(autoCreate !== undefined ? { autoCreate } : {}),
  };
}

/**
 * Secondary reads make Mongoose switch off both of its defaults, and passing true to connect
 * instead is rejected. Collections and indexes are created on the primary whatever the read
 * preference is, so both are done here unless the operator turned them off.
 *
 * DocumentDB needs even empty collections to exist before a transaction touches them, including
 * retention-only updates, so those are awaited. Indexes are built in the background by Mongoose's
 * own start step, run again: explicit builds wait for it, and DocumentDB takes one build per
 * collection at a time. Each model logs an index that cannot be built.
 */
async function prepareModels(connection: MongoConnectionLike, opts: MongoConnectionOptions) {
  const models = Object.values(connection.models ?? {});
  if (connection.config?.autoCreate === false && opts.autoCreate === undefined) {
    // Model.createCollection handles existing collections and concurrent creation.
    await Promise.all(
      models
        .filter((model) => model.schema.options.autoCreate == null)
        .map((model) => model.createCollection()),
    );
  }
  if (connection.config?.autoIndex !== false || opts.autoIndex !== undefined) {
    return;
  }
  connection.set?.('autoIndex', true);
  for (const model of models) {
    model.$init = undefined;
    model.init().catch(() => logger.debug('[connectDb] An index was not built'));
  }
}

function attachConnectionListeners(connection: MongoConnectionLike): void {
  const target = connection as MongoConnectionLike & { [LISTENERS_ATTACHED]?: boolean };
  if (target[LISTENERS_ATTACHED]) {
    return;
  }
  target[LISTENERS_ATTACHED] = true;

  connection.on('error', (err) => {
    logger.error('[connectDb] MongoDB connection error:', err);
  });

  connection.on('disconnected', () => {
    logger.warn('[connectDb] MongoDB connection lost (disconnected)');
  });

  connection.on('reconnected', () => {
    logger.info('[connectDb] MongoDB connection restored (reconnected)');
  });

  connection.on('close', () => {
    logger.info('[connectDb] MongoDB connection closed');
  });
}

/**
 * Creates a cached MongoDB connector bound to a Mongoose instance and URI.
 * Validates `uri` and attaches lifecycle logging listeners eagerly at setup time.
 */
export function createMongoConnector<TConn extends MongoConnectionLike = MongoConnectionLike>({
  mongoose,
  uri,
  env,
  cacheHost,
}: MongoConnectorConfig<TConn>): (
  extra?: Pick<MongoConnectionOptions, 'monitorCommands'>,
) => Promise<TConn> {
  if (!uri) {
    throw new Error('Please define the MONGO_URI environment variable');
  }

  const address = cleanMongoUri(uri);
  const host: { mongoose?: MongoConnectionCache<TConn> } = cacheHost ?? {};
  if (!host.mongoose) {
    host.mongoose = { conn: null, promise: null };
  }
  const cached = host.mongoose;

  attachConnectionListeners(mongoose.connection);

  return async function connectDb(extra): Promise<TConn> {
    if (cached.conn && cached.conn.readyState === 1) {
      return cached.conn;
    }

    if (cached.conn?.readyState === 0) {
      cached.conn = null;
      cached.promise = null;
    }

    if (!cached.promise) {
      const opts = { ...buildMongoConnectionOptions(env ?? process.env, address), ...extra };
      logger.info('Mongo Connection options');
      logger.info(JSON.stringify(opts, null, 2));
      mongoose.set('strictQuery', true);
      const pending = mongoose
        .connect(address, opts)
        .then(async ({ connection }) => {
          await prepareModels(connection, opts);
          return connection;
        })
        .catch((err) => {
          if (cached.promise === pending) {
            cached.promise = null;
          }
          throw err;
        });
      cached.promise = pending;
    }

    const pending = cached.promise;
    const conn = await pending;
    if (cached.promise === pending) {
      cached.conn = conn;
    }

    return conn;
  };
}

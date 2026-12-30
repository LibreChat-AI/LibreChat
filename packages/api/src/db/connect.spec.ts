import { Mongoose } from 'mongoose';
import { EventEmitter } from 'events';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { logger, prepareIndexes } from '@librechat/data-schemas';
import type { MongoConnectionCache, MongoConnectionLike, MongooseLike } from './connect';
import {
  DEFAULT_MAX_IDLE_TIME_MS,
  buildMongoConnectionOptions,
  createMongoConnector,
  parseNonNegativeInt,
} from './connect';

class FakeConnection extends EventEmitter implements MongoConnectionLike {
  readyState = 0;
}

function createFakeMongoose(connection = new FakeConnection()) {
  const connect = jest.fn(async () => {
    connection.readyState = 1;
    return { connection };
  });
  const set = jest.fn();
  const mongoose: MongooseLike<FakeConnection> = {
    connection,
    set,
    connect,
  };
  return { mongoose, connection, connect, set };
}

describe('parseNonNegativeInt', () => {
  test('parses valid non-negative integers including zero and surrounding whitespace', () => {
    expect(parseNonNegativeInt('0')).toBe(0);
    expect(parseNonNegativeInt('60000')).toBe(60000);
    expect(parseNonNegativeInt(' 120000 ')).toBe(120000);
  });

  test('returns undefined for unset, blank, negative, float, trailing-unit, or unsafe inputs', () => {
    expect(parseNonNegativeInt(undefined)).toBeUndefined();
    expect(parseNonNegativeInt('')).toBeUndefined();
    expect(parseNonNegativeInt('   ')).toBeUndefined();
    expect(parseNonNegativeInt('-1')).toBeUndefined();
    expect(parseNonNegativeInt('12.5')).toBeUndefined();
    expect(parseNonNegativeInt('60s')).toBeUndefined();
    expect(parseNonNegativeInt('not-a-number')).toBeUndefined();
    expect(parseNonNegativeInt('9999999999999999999999')).toBeUndefined();
  });
});

describe('buildMongoConnectionOptions', () => {
  test('applies maxIdleTimeMS default and leaves optional tunables omitted when unset', () => {
    const options = buildMongoConnectionOptions({});

    expect(options).toEqual({
      bufferCommands: false,
      maxIdleTimeMS: DEFAULT_MAX_IDLE_TIME_MS,
    });
    expect(options).not.toHaveProperty('heartbeatFrequencyMS');
    expect(options).not.toHaveProperty('maxPoolSize');
    expect(options).not.toHaveProperty('minPoolSize');
    expect(options).not.toHaveProperty('maxConnecting');
    expect(options).not.toHaveProperty('waitQueueTimeoutMS');
    expect(options).not.toHaveProperty('autoIndex');
    expect(options).not.toHaveProperty('autoCreate');
  });

  test('respects explicit overrides for maxIdleTimeMS and heartbeatFrequencyMS', () => {
    const options = buildMongoConnectionOptions({
      MONGO_MAX_IDLE_TIME_MS: '120000',
      MONGO_HEARTBEAT_FREQUENCY_MS: '5000',
    });

    expect(options).toEqual({
      bufferCommands: false,
      maxIdleTimeMS: 120000,
      heartbeatFrequencyMS: 5000,
    });
  });

  test('respects explicit 0 for MONGO_MAX_IDLE_TIME_MS to disable idle recycling', () => {
    const options = buildMongoConnectionOptions({
      MONGO_MAX_IDLE_TIME_MS: '0',
    });

    expect(options.maxIdleTimeMS).toBe(0);
  });

  test('falls back to default maxIdleTimeMS for invalid, negative, or suffixed values', () => {
    for (const bad of ['not-a-number', '-1', '60s', '12.5', '']) {
      const options = buildMongoConnectionOptions({ MONGO_MAX_IDLE_TIME_MS: bad });
      expect(options.maxIdleTimeMS).toBe(DEFAULT_MAX_IDLE_TIME_MS);
    }
  });

  test('omits heartbeatFrequencyMS for zero, negative, or non-numeric values', () => {
    for (const bad of ['0', '-100', '5s', 'abc', '']) {
      const options = buildMongoConnectionOptions({ MONGO_HEARTBEAT_FREQUENCY_MS: bad });
      expect(options).not.toHaveProperty('heartbeatFrequencyMS');
    }
  });

  test('preserves maxIdleTimeMS from MONGO_URI when env var is unset', () => {
    const options = buildMongoConnectionOptions({
      MONGO_URI: 'mongodb://host1:27017,host2:27017/db?retryWrites=true&maxidletimems=300000',
    });

    expect(options).not.toHaveProperty('maxIdleTimeMS');
  });

  test('lets explicit MONGO_MAX_IDLE_TIME_MS override a URI query parameter', () => {
    const options = buildMongoConnectionOptions({
      MONGO_URI: 'mongodb://127.0.0.1:27017/db?maxIdleTimeMS=300000',
      MONGO_MAX_IDLE_TIME_MS: '0',
    });

    expect(options.maxIdleTimeMS).toBe(0);
  });

  test('preserves optionalEnabled behavior for blank MONGO_AUTO_INDEX and MONGO_AUTO_CREATE', () => {
    const blank = buildMongoConnectionOptions({
      MONGO_AUTO_INDEX: '',
      MONGO_AUTO_CREATE: '   ',
    });
    expect(blank).not.toHaveProperty('autoIndex');
    expect(blank).not.toHaveProperty('autoCreate');

    const explicit = buildMongoConnectionOptions({
      MONGO_MAX_POOL_SIZE: '10',
      MONGO_MIN_POOL_SIZE: '2',
      MONGO_MAX_CONNECTING: '4',
      MONGO_WAIT_QUEUE_TIMEOUT_MS: '5000',
      MONGO_AUTO_INDEX: 'false',
      MONGO_AUTO_CREATE: 'true',
    });
    expect(explicit).toMatchObject({
      maxPoolSize: 10,
      minPoolSize: 2,
      maxConnecting: 4,
      waitQueueTimeoutMS: 5000,
      autoIndex: false,
      autoCreate: true,
    });
  });
});

async function waitFor(done: () => Promise<boolean>): Promise<void> {
  while (!(await done().catch(() => false)))
    await new Promise((resolve) => setTimeout(resolve, 20));
}

describe('createMongoConnector', () => {
  beforeEach(() => {
    jest.spyOn(logger, 'info').mockImplementation(() => logger);
    jest.spyOn(logger, 'warn').mockImplementation(() => logger);
    jest.spyOn(logger, 'error').mockImplementation(() => logger);
  });

  test('prepares collections and indexes with secondaryPreferred unless explicitly disabled', async () => {
    const server = await MongoMemoryServer.create();
    const mongoose = new Mongoose();
    try {
      const address = { type: String, unique: true };
      const Reply = mongoose.model(
        'ChannelReply',
        new mongoose.Schema({ conversationId: String, address }),
      );
      const names = async () => Object.keys(await Reply.collection.indexInformation());
      const connect = (db: string, env: NodeJS.ProcessEnv) =>
        createMongoConnector({
          mongoose,
          uri: `${server.getUri(db)}?readPreference=secondaryPreferred`,
          env,
          prepareIndexes: () => prepareIndexes(mongoose),
        })();

      const managed = await connect('managed', {});
      expect(await managed.listCollections()).toContainEqual(
        expect.objectContaining({ name: 'channelreplies' }),
      );
      /** Explicit builds of a feature wait for this, as they do for Mongoose's own. */
      await Reply.init();
      expect(await names()).toEqual(['_id_', 'address_1']);
      const logs = mongoose.connection.collection('logs');
      await waitFor(async () => (await logs.indexes()).length === 3);

      await Reply.collection.insertOne({ address: 'a' });
      await Reply.collection.dropIndex('address_1');
      await mongoose.disconnect();
      await connect('managed', {});
      await Reply.init();
      expect(await names()).toEqual(['_id_']);
      await mongoose.disconnect();

      await connect('unindexed', { MONGO_AUTO_INDEX: 'false' });
      expect(await names()).toEqual(['_id_']);
      await mongoose.disconnect();

      const manual = await connect('manual', {
        MONGO_AUTO_CREATE: 'false',
        MONGO_AUTO_INDEX: 'false',
      });
      expect(await manual.listCollections()).toEqual([]);
    } finally {
      await mongoose.disconnect();
      await server.stop();
    }
  });

  test.each([
    ['mongodb://host/db?useUnifiedTopology=true', 'mongodb://host/db'],
    [
      'mongodb://host/db?useNewUrlParser=0&retryWrites=false',
      'mongodb://host/db?retryWrites=false',
    ],
    ['mongodb://host?useNewUrlParser=false&USEUNIFIEDTOPOLOGY=', 'mongodb://host'],
    [
      'mongodb+srv://cluster/?tls=true&%75seNewUrlParser&appName=a%20b&useNewUrlParser=other',
      'mongodb+srv://cluster/?tls=true&appName=a%20b',
    ],
    [
      'mongodb://user:p%3F&useNewUrlParser=x@a:1,b:2/db?useUnifiedTopology=x&maxIdleTimeMS=123',
      'mongodb://user:p%3F&useNewUrlParser=x@a:1,b:2/db?maxIdleTimeMS=123',
    ],
    [
      'mongodb://user:p?useNewUrlParser=x&y@host/db?useUnifiedTopology=1&maxIdleTimeMS=0',
      'mongodb://user:p?useNewUrlParser=x&y@host/db?maxIdleTimeMS=0',
    ],
    [
      'mongodb://host/db?appName=a;useNewUrlParser=b&useUnifiedTopology=%ZZ&other=%ZZ#part',
      'mongodb://host/db?appName=a;useNewUrlParser=b&other=%ZZ#part',
    ],
    [
      'mongodb://host/db?useNew\tUrlParser=x&%09useNewUrlParser=y',
      'mongodb://host/db?%09useNewUrlParser=y',
    ],
    ['mongodb://host/db?useUnifiedTopology ', 'mongodb://host/db'],
    ['mongodb://host/?&useNewUrlParser=true&&', 'mongodb://host/'],
    ['mongodb://user:p?useUnifiedTopology=x@host/db', undefined],
    [
      'mongodb://host/db?appName=useUnifiedTopology&%2575seNewUrlParser=x#?useNewUrlParser',
      undefined,
    ],
    ['mongodb://host/db', undefined],
  ])('passes only current MongoDB options to the driver (case %#)', async (uri, cleaned) => {
    const warning = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const { mongoose, connect } = createFakeMongoose();
    await createMongoConnector({ mongoose, uri, env: {} })();
    if (cleaned) {
      expect(warning).toHaveBeenCalledWith(
        'MongoDB ignores useNewUrlParser and useUnifiedTopology. Remove them from MONGO_URI.',
      );
    } else {
      expect(warning).not.toHaveBeenCalled();
    }
    const options = cleaned?.includes('maxIdleTimeMS')
      ? { bufferCommands: false }
      : expect.anything();
    expect(connect).toHaveBeenCalledWith(cleaned ?? uri, options);
  });

  test('throws eagerly when MONGO_URI is missing', () => {
    const { mongoose } = createFakeMongoose();
    expect(() => createMongoConnector({ mongoose, uri: undefined })).toThrow(
      'Please define the MONGO_URI environment variable',
    );
  });

  test('has commands reported only where the caller asks for it', async () => {
    const uri = 'mongodb://127.0.0.1:27017/test';
    const connected = async (extra?: { monitorCommands: boolean }) => {
      const { mongoose, connect } = createFakeMongoose();
      await createMongoConnector({ mongoose, uri, env: {}, cacheHost: {} })(extra);
      return connect;
    };
    const reported = expect.objectContaining({ monitorCommands: true });
    expect(await connected({ monitorCommands: true })).toHaveBeenCalledWith(uri, reported);
    expect(await connected()).not.toHaveBeenCalledWith(uri, reported);
  });

  test('returns mongoose.connection and reuses cached connection while readyState is 1', async () => {
    const { mongoose, connection, connect, set } = createFakeMongoose();
    const cacheHost: { mongoose?: MongoConnectionCache<FakeConnection> } = {};
    const connectDb = createMongoConnector({
      mongoose,
      uri: 'mongodb://127.0.0.1:27017/test',
      env: {},
      cacheHost,
    });

    const first = await connectDb();
    const second = await connectDb();

    expect(first).toBe(connection);
    expect(second).toBe(connection);
    expect(connect).toHaveBeenCalledTimes(1);
    expect(connect).toHaveBeenCalledWith('mongodb://127.0.0.1:27017/test', {
      bufferCommands: false,
      maxIdleTimeMS: DEFAULT_MAX_IDLE_TIME_MS,
    });
    expect(set).toHaveBeenCalledWith('strictQuery', true);
  });

  test('deduplicates concurrent initial connect calls', async () => {
    const connection = new FakeConnection();
    let resolveConnect!: (value: { connection: FakeConnection }) => void;
    const connect = jest.fn(
      () =>
        new Promise<{ connection: FakeConnection }>((resolve) => {
          resolveConnect = resolve;
        }),
    );
    const mongoose: MongooseLike<FakeConnection> = {
      connection,
      set: jest.fn(),
      connect,
    };
    const connectDb = createMongoConnector({
      mongoose,
      uri: 'mongodb://127.0.0.1:27017/test',
      env: {},
    });

    const p1 = connectDb();
    const p2 = connectDb();
    connection.readyState = 1;
    resolveConnect({ connection });

    const [c1, c2] = await Promise.all([p1, p2]);
    expect(c1).toBe(connection);
    expect(c2).toBe(connection);
    expect(connect).toHaveBeenCalledTimes(1);
  });

  test('clears failed promise so subsequent calls retry connecting', async () => {
    const { mongoose, connection, connect } = createFakeMongoose();
    connect.mockRejectedValueOnce(new Error('transient boot failure'));

    const connectDb = createMongoConnector({
      mongoose,
      uri: 'mongodb://127.0.0.1:27017/test',
      env: {},
    });

    await expect(connectDb()).rejects.toThrow('transient boot failure');

    const recovered = await connectDb();
    expect(recovered).toBe(connection);
    expect(connect).toHaveBeenCalledTimes(2);
  });

  test('reconnects once when cached connection drops and deduplicates concurrent reconnects', async () => {
    const connection = new FakeConnection();
    let resolveReconnect!: (value: { connection: FakeConnection }) => void;
    const connect = jest
      .fn<Promise<{ connection: FakeConnection }>, [string, unknown]>()
      .mockImplementationOnce(async () => {
        connection.readyState = 1;
        return { connection };
      })
      .mockImplementationOnce(
        () =>
          new Promise<{ connection: FakeConnection }>((resolve) => {
            resolveReconnect = resolve;
          }),
      );
    const mongoose: MongooseLike<FakeConnection> = {
      connection,
      set: jest.fn(),
      connect,
    };
    const connectDb = createMongoConnector({
      mongoose,
      uri: 'mongodb://127.0.0.1:27017/test',
      env: {},
    });

    await connectDb();
    connection.readyState = 0;

    const p1 = connectDb();
    const p2 = connectDb();
    connection.readyState = 1;
    resolveReconnect({ connection });

    const [c1, c2] = await Promise.all([p1, p2]);
    expect(c1).toBe(connection);
    expect(c2).toBe(connection);
    expect(connect).toHaveBeenCalledTimes(2);
  });

  test.each([2, 3])('does not reopen a cached connection in readyState %i', async (state) => {
    const { mongoose, connection, connect } = createFakeMongoose();
    const connectDb = createMongoConnector({
      mongoose,
      uri: 'mongodb://127.0.0.1:27017/test',
      env: {},
    });

    await connectDb();
    connection.readyState = state;

    await expect(connectDb()).resolves.toBe(connection);
    expect(connect).toHaveBeenCalledTimes(1);
  });

  test('attaches lifecycle logging listeners once per connection instance', () => {
    const { mongoose, connection } = createFakeMongoose();
    createMongoConnector({ mongoose, uri: 'mongodb://127.0.0.1:27017/test', env: {} });
    createMongoConnector({ mongoose, uri: 'mongodb://127.0.0.1:27017/test', env: {} });

    expect(connection.listenerCount('error')).toBe(1);
    expect(connection.listenerCount('disconnected')).toBe(1);
    expect(connection.listenerCount('reconnected')).toBe(1);
    expect(connection.listenerCount('close')).toBe(1);

    const err = new Error('boom');
    connection.emit('error', err);
    connection.emit('disconnected');
    connection.emit('reconnected');
    connection.emit('close');

    expect(logger.error).toHaveBeenCalledWith('[connectDb] MongoDB connection error:', err);
    expect(logger.warn).toHaveBeenCalledWith('[connectDb] MongoDB connection lost (disconnected)');
    expect(logger.info).toHaveBeenCalledWith(
      '[connectDb] MongoDB connection restored (reconnected)',
    );
    expect(logger.info).toHaveBeenCalledWith('[connectDb] MongoDB connection closed');
  });
});

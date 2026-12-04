const { MongoMemoryServer } = require('mongodb-memory-server');

describe('api/db/connect CJS wiring', () => {
  let mongoServer;
  let mongoose;
  let logger;
  let connectDb;
  let buildMongoConnectionOptions;
  let originalUri;

  beforeAll(async () => {
    originalUri = process.env.MONGO_URI;
    mongoServer = await MongoMemoryServer.create();
    process.env.MONGO_URI = mongoServer.getUri();
    delete global.mongoose;

    jest.resetModules();
    mongoose = require('mongoose');
    ({ logger } = require('@librechat/data-schemas'));
    jest.spyOn(logger, 'warn').mockImplementation(() => {});
    jest.spyOn(logger, 'info').mockImplementation(() => {});
    ({ connectDb, buildMongoConnectionOptions } = require('./connect'));
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongoServer.stop();
    delete global.mongoose;
    if (originalUri === undefined) {
      delete process.env.MONGO_URI;
    } else {
      process.env.MONGO_URI = originalUri;
    }
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('re-exports buildMongoConnectionOptions with the maxIdleTimeMS default', () => {
    expect(buildMongoConnectionOptions({})).toEqual({
      bufferCommands: false,
      maxIdleTimeMS: 60000,
    });
  });

  test('throws at module load when MONGO_URI is unset', () => {
    const saved = process.env.MONGO_URI;
    process.env.MONGO_URI = '';
    try {
      jest.isolateModules(() => {
        expect(() => require('./connect')).toThrow(
          'Please define the MONGO_URI environment variable',
        );
      });
    } finally {
      process.env.MONGO_URI = saved;
    }
  });

  test('establishes a real connection, returns mongoose.connection, and reuses the cache', async () => {
    const connectSpy = jest.spyOn(mongoose, 'connect');

    const first = await connectDb();
    const second = await connectDb();

    expect(first).toBe(mongoose.connection);
    expect(second).toBe(first);
    expect(first.readyState).toBe(1);
    expect(connectSpy).toHaveBeenCalledTimes(1);
  });

  test('logs connection lifecycle events on mongoose.connection', () => {
    mongoose.connection.emit('disconnected');
    expect(logger.warn).toHaveBeenCalledWith('[connectDb] MongoDB connection lost (disconnected)');

    mongoose.connection.emit('reconnected');
    expect(logger.info).toHaveBeenCalledWith(
      '[connectDb] MongoDB connection restored (reconnected)',
    );

    mongoose.connection.emit('close');
    expect(logger.info).toHaveBeenCalledWith('[connectDb] MongoDB connection closed');
  });
});

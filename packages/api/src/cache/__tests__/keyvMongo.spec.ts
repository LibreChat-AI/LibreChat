import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { logger, buildMissingIndexes } from '@librechat/data-schemas';
import type { CreateIndexesOptions } from 'mongodb';
import keyvMongo from '../keyvMongo';

type Store = typeof keyvMongo;
const KeyvMongo = keyvMongo.constructor as new (options: { collection: string }) => Store;

let mongoServer: MongoMemoryServer;

async function keyIndexNames(collection: string): Promise<string[]> {
  const indexes = await mongoose.connection.db!.collection(collection).indexes();
  return indexes.filter((index) => index.key.key === 1).map((index) => index.name ?? '');
}

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
});

afterEach(async () => {
  jest.restoreAllMocks();
  await mongoose.disconnect();
});

afterAll(async () => {
  await mongoServer?.stop();
});

describe('KeyvMongo key index', () => {
  it('indexes the store by key once it is first used', async () => {
    await mongoose.connect(mongoServer.getUri());
    const store = new KeyvMongo({ collection: 'keyv_indexed' });

    await store.set('ban:user-1', 'value');

    await waitFor(async () => (await keyIndexNames('keyv_indexed')).length === 1);
    await expect(store.get('ban:user-1')).resolves.toBe('value');
  });

  it('builds the indexes that `migrate:indexes` looks for in the same collection', async () => {
    await mongoose.connect(mongoServer.getUri());
    const logs = mongoose.connection.db!.collection('logs');
    await keyvMongo.set('ban:user-1', 'value');
    await waitFor(async () => (await logs.indexes()).length === 3);
    await expect(
      buildMissingIndexes({ models: {}, connection: mongoose.connection }),
    ).resolves.toEqual({ built: 0, failed: 0 });
  });

  it('builds no index when the deployment disables auto indexing', async () => {
    await mongoose.connect(mongoServer.getUri(), { autoIndex: false });
    const store = new KeyvMongo({ collection: 'keyv_unindexed' });

    await store.set('ban:user-1', 'value');
    await new Promise((resolve) => setTimeout(resolve, 200));

    await expect(keyIndexNames('keyv_unindexed')).resolves.toEqual([]);
  });

  describe('on a collection that already has a key_1 index', () => {
    /** Uses the store until both builds have ended, and returns what was logged. */
    async function start(collection: string, options: CreateIndexesOptions) {
      await mongoose.connect(mongoServer.getUri(), { autoIndex: true });
      const stored = mongoose.connection.db!.collection(collection);
      await stored.createIndex({ key: 1 }, { name: 'key_1', ...options });
      const before = await stored.indexes();
      const error = jest.spyOn(logger, 'error').mockImplementation(() => logger);
      const warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
      const list = jest.spyOn(Object.getPrototypeOf(stored), 'indexes');

      const store = new KeyvMongo({ collection });
      await store.set('ban:user-1', 'value');
      await expect(store.get('ban:user-1')).resolves.toBe('value');
      /** Ours is refused: the store then reads the indexes, whose answer decides, or warns. */
      await waitFor(async () => list.mock.results.length + warn.mock.calls.length > 0);
      await list.mock.results[0]?.value;
      await waitFor(async () => (await stored.listIndexes().toArray()).length === 3);

      expect(await stored.listIndexes().toArray()).toEqual(expect.arrayContaining(before));
      return [...error.mock.calls, ...warn.mock.calls].map(([message]) => String(message));
    }

    it('uses a unique one and logs nothing', async () => {
      await expect(start('keyv_unique', { unique: true })).resolves.toEqual([]);
    });

    it.each<[string, CreateIndexesOptions]>([
      ['partial', { partialFilterExpression: { value: { $exists: true } } }],
      ['sparse', { sparse: true }],
      ['hidden', { hidden: true }],
      ['collation', { collation: { locale: 'en', strength: 2 } }],
    ])('still warns about one that not every lookup can use: %s', async (name, options) => {
      await expect(start(`keyv_${name}`, options)).resolves.toContain(
        `[KeyvMongo] Could not index "keyv_${name}" by key`,
      );
    });
  });

  it('still warns when the database refuses the index and there is no other', async () => {
    await mongoose.connect(mongoServer.getUri(), { autoIndex: true });
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
    jest.spyOn(logger, 'error').mockImplementation(() => logger);
    const refusal = new Error('not authorized');
    jest
      .spyOn(
        Object.getPrototypeOf(mongoose.connection.db!.collection('keyv_refused')),
        'createIndex',
      )
      .mockRejectedValue(refusal);

    await new KeyvMongo({ collection: 'keyv_refused' }).set('ban:user-1', 'value');

    await waitFor(async () => warn.mock.calls.length === 2);
    expect(warn).toHaveBeenCalledWith('[KeyvMongo] Could not index "keyv_refused" by key', refusal);
  });

  it('builds its key and expiry indexes sequentially so single-build engines never reject the second', async () => {
    await mongoose.connect(mongoServer.getUri(), { autoIndex: true });
    const orig = mongoose.mongo.Collection.prototype.createIndex;
    let inFlight = 0;
    let rejected = 0;
    jest
      .spyOn(mongoose.mongo.Collection.prototype, 'createIndex')
      .mockImplementation(async function (this: mongoose.mongo.Collection, ...args: unknown[]) {
        if (this.collectionName !== 'keyv_serial') {
          return orig.apply(this, args as Parameters<typeof orig>);
        }
        if (inFlight > 0) {
          rejected += 1;
          throw new mongoose.mongo.MongoServerError({
            code: 40333,
            errmsg: 'index build in progress',
          });
        }
        inFlight += 1;
        try {
          await new Promise((resolve) => setTimeout(resolve, 20));
          return await orig.apply(this, args as Parameters<typeof orig>);
        } finally {
          inFlight -= 1;
        }
      });

    await new KeyvMongo({ collection: 'keyv_serial' }).set('ban:user-1', 'value');
    await waitFor(
      async () => (await mongoose.connection.db!.collection('keyv_serial').indexes()).length === 3,
    );
    expect(rejected).toBe(0);
  });

  it('waits 60s before retrying index builds after a transient failure', async () => {
    await mongoose.connect(mongoServer.getUri(), { autoIndex: true });
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
    const orig = mongoose.mongo.Collection.prototype.createIndex;
    let fail = true;
    const spy = jest
      .spyOn(mongoose.mongo.Collection.prototype, 'createIndex')
      .mockImplementation(async function (this: mongoose.mongo.Collection, ...args: unknown[]) {
        if (this.collectionName === 'keyv_cooldown' && fail) {
          throw new mongoose.mongo.MongoNetworkError('transient');
        }
        return orig.apply(this, args as Parameters<typeof orig>);
      });

    const store = new KeyvMongo({ collection: 'keyv_cooldown' });
    await store.set('k1', 'v1');
    await waitFor(async () => warn.mock.calls.length === 2);

    fail = false;
    await store.get('k1');
    await new Promise((r) => setTimeout(r, 40));
    expect((await mongoose.connection.db!.collection('keyv_cooldown').indexes()).length).toBe(1);

    const now = Date.now();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now + 61_000);
    await store.get('k1');
    clock.mockRestore();
    await waitFor(
      async () =>
        (await mongoose.connection.db!.collection('keyv_cooldown').indexes()).length === 3,
    );
    spy.mockRestore();
  });
});

async function waitFor(check: () => Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) {
      throw new Error('Timed out waiting for the key index');
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

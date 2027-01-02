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
  jest.useRealTimers();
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

    const realNow = Date.now.bind(Date);
    const clock = jest.spyOn(Date, 'now').mockImplementation(() => realNow() + 61_000);
    try {
      await store.get('k1');
      await waitFor(
        async () =>
          (await mongoose.connection.db!.collection('keyv_cooldown').indexes()).length === 3,
      );
    } finally {
      clock.mockRestore();
    }
    spy.mockRestore();
  });

  it.each(['normal', 'stalled-key', 'late-resolve', 'late-reject', 'transient-key'] as const)(
    'bounds key wait, preserves order, avoids duplicate open commands, and clears timers (%s)',
    async (mode) => {
      await mongoose.connect(mongoServer.getUri(), { autoIndex: true });
      jest.spyOn(logger, 'warn').mockImplementation(() => logger);
      const col = `keyv_mode_${mode}`;
      const order: string[] = [];
      let keyCalls = 0;
      let expiryCalls = 0;
      let resolveLateKey!: (name: string) => void;
      let rejectLateKey!: (err: Error) => void;
      const orig = mongoose.mongo.Collection.prototype.createIndex;
      const origIndexes = mongoose.mongo.Collection.prototype.indexes;
      const origUpdateOne = mongoose.mongo.Collection.prototype.updateOne;
      const origFindOne = mongoose.mongo.Collection.prototype.findOne;
      jest.spyOn(mongoose.mongo.Collection.prototype, 'indexes').mockImplementation(async function (
        this: mongoose.mongo.Collection,
        ...args: unknown[]
      ) {
        if (this.collectionName === col) return [];
        return origIndexes.apply(this, args as Parameters<typeof origIndexes>);
      });
      jest
        .spyOn(mongoose.mongo.Collection.prototype, 'updateOne')
        .mockImplementation(async function (this: mongoose.mongo.Collection, ...args: unknown[]) {
          if (this.collectionName === col) return { acknowledged: true } as never;
          return origUpdateOne.apply(this, args as Parameters<typeof origUpdateOne>);
        });
      jest.spyOn(mongoose.mongo.Collection.prototype, 'findOne').mockImplementation(async function (
        this: mongoose.mongo.Collection,
        ...args: unknown[]
      ) {
        if (this.collectionName === col) return { key: 'k1', value: 'v1' } as never;
        return origFindOne.apply(this, args as Parameters<typeof origFindOne>);
      });

      jest
        .spyOn(mongoose.mongo.Collection.prototype, 'createIndex')
        .mockImplementation(async function (this: mongoose.mongo.Collection, ...args: unknown[]) {
          if (this.collectionName !== col) {
            return orig.apply(this, args as Parameters<typeof orig>);
          }
          const spec = args[0] as Record<string, unknown>;
          const field = 'key' in spec ? 'key' : 'expiresAt';
          order.push(field);
          if (field === 'expiresAt') {
            expiryCalls += 1;
            if (mode === 'stalled-key' && expiryCalls === 1) {
              throw new mongoose.mongo.MongoNetworkError('transient expiry error');
            }
            return 'expiresAt_1';
          }
          keyCalls += 1;
          if (mode === 'normal') {
            await new Promise((r) => setTimeout(r, 10));
            return 'key_1';
          }
          if (mode === 'stalled-key') {
            return new Promise<string>(() => undefined);
          }
          if ((mode === 'late-resolve' || mode === 'late-reject') && keyCalls === 1) {
            return new Promise<string>((res, rej) => {
              resolveLateKey = res;
              rejectLateKey = rej;
            });
          }
          if (mode === 'transient-key' && keyCalls === 1) {
            throw new mongoose.mongo.MongoNetworkError('transient key error');
          }
          return 'key_1';
        });

      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
      try {
        const store = new KeyvMongo({ collection: col });
        await store.set('k1', 'v1');

        if (mode === 'normal') {
          await jest.advanceTimersByTimeAsync(20);
          expect(order).toEqual(['key', 'expiresAt']);
          expect(jest.getTimerCount()).toBe(0);
          return;
        }
        if (mode === 'stalled-key') {
          await store.get('k1');
          expect([keyCalls, expiryCalls]).toEqual([1, 0]);
          await jest.advanceTimersByTimeAsync(60_000);
          expect([keyCalls, expiryCalls]).toEqual([1, 1]);
          expect(jest.getTimerCount()).toBe(0);
          await store.get('k1');
          expect([keyCalls, expiryCalls]).toEqual([1, 1]);
          await jest.advanceTimersByTimeAsync(60_000);
          await store.get('k1');
          await jest.advanceTimersByTimeAsync(10);
          expect([keyCalls, expiryCalls]).toEqual([1, 2]);
          expect(jest.getTimerCount()).toBe(0);
          return;
        }
        if (mode === 'late-resolve') {
          await jest.advanceTimersByTimeAsync(60_000);
          expect(expiryCalls).toBe(1);
          resolveLateKey('key_1');
          await jest.advanceTimersByTimeAsync(61_000);
          await store.get('k1');
          expect([keyCalls, expiryCalls]).toEqual([1, 1]);
          expect(jest.getTimerCount()).toBe(0);
          return;
        }
        if (mode === 'late-reject') {
          await jest.advanceTimersByTimeAsync(60_000);
          expect(expiryCalls).toBe(1);
          rejectLateKey(new mongoose.mongo.MongoNetworkError('late drop'));
          await jest.advanceTimersByTimeAsync(1_000);
          await store.get('k1');
          expect(keyCalls).toBe(1);
          await jest.advanceTimersByTimeAsync(60_000);
          await store.get('k1');
          await jest.advanceTimersByTimeAsync(10);
          expect(keyCalls).toBe(2);
          await store.get('k1');
          expect([keyCalls, expiryCalls]).toEqual([2, 1]);
          expect(jest.getTimerCount()).toBe(0);
          return;
        }
        // transient-key
        await jest.advanceTimersByTimeAsync(10);
        expect(order).toEqual(['key', 'expiresAt']);
        expect(jest.getTimerCount()).toBe(0);
        await store.get('k1');
        expect(keyCalls).toBe(1);
        await jest.advanceTimersByTimeAsync(60_000);
        await store.get('k1');
        await jest.advanceTimersByTimeAsync(10);
        expect([keyCalls, expiryCalls]).toEqual([2, 1]);
        expect(jest.getTimerCount()).toBe(0);
      } finally {
        jest.useRealTimers();
      }
    },
  );

  it('retries key index after transient acceptExisting error, but stops when check is refused', async () => {
    await mongoose.connect(mongoServer.getUri(), { autoIndex: true });
    jest.spyOn(logger, 'warn').mockImplementation(() => logger);
    const unauth = new mongoose.mongo.MongoServerError({ code: 13, errmsg: 'not authorized' });
    const origCreate = mongoose.mongo.Collection.prototype.createIndex;
    const origIndexes = mongoose.mongo.Collection.prototype.indexes;

    await mongoose.connection
      .db!.collection('keyv_accept_transient')
      .createIndex({ key: 1 }, { unique: true });
    let createCalls = 0;
    let indexCalls = 0;
    jest
      .spyOn(mongoose.mongo.Collection.prototype, 'createIndex')
      .mockImplementation(async function (this: mongoose.mongo.Collection, ...args: unknown[]) {
        if (
          this.collectionName.startsWith('keyv_accept_') &&
          'key' in (args[0] as Record<string, unknown>)
        ) {
          createCalls += 1;
          throw unauth;
        }
        return origCreate.apply(this, args as Parameters<typeof origCreate>);
      });
    jest.spyOn(mongoose.mongo.Collection.prototype, 'indexes').mockImplementation(async function (
      this: mongoose.mongo.Collection,
      ...args: unknown[]
    ) {
      if (this.collectionName === 'keyv_accept_transient' && ++indexCalls === 1) {
        throw new mongoose.mongo.MongoNetworkError('transient listIndexes');
      }
      if (this.collectionName === 'keyv_accept_refused') {
        throw unauth;
      }
      return origIndexes.apply(this, args as Parameters<typeof origIndexes>);
    });

    const transientStore = new KeyvMongo({ collection: 'keyv_accept_transient' });
    await transientStore.set('k1', 'v1');
    await waitFor(async () => createCalls === 1 && indexCalls === 1);
    const clock1 = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000);
    await transientStore.get('k1');
    clock1.mockRestore();
    await waitFor(async () => createCalls === 2 && indexCalls === 2);

    createCalls = 0;
    const refusedStore = new KeyvMongo({ collection: 'keyv_accept_refused' });
    await refusedStore.set('k1', 'v1');
    await waitFor(async () => createCalls === 1);
    await new Promise((r) => setTimeout(r, 40));
    const clock2 = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000);
    await refusedStore.get('k1');
    clock2.mockRestore();
    await new Promise((r) => setTimeout(r, 40));
    expect(createCalls).toBe(1);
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

import mongoose from 'mongoose';
import { EventEmitter } from 'events';
import { GridFSBucket } from 'mongodb';
import {
  logger,
  buildIndexWithRetry,
  isPermanentIndexError,
  isTransientTopologyError,
} from '@librechat/data-schemas';
import type { Db, Collection, ReadPreference, IndexDescriptionInfo } from 'mongodb';

interface KeyvMongoOptions {
  url?: string;
  collection?: string;
  useGridFS?: boolean;
  readPreference?: ReadPreference;
}

interface GridFSClient {
  bucket: GridFSBucket;
  store: Collection;
  db: Db;
}

interface CollectionClient {
  store: Collection;
  db: Db;
}

type Client = GridFSClient | CollectionClient;

interface IndexState {
  inFlight: Promise<void> | null;
  retryAfter: number;
}

interface StoreIndexState {
  key: IndexState;
  expiry: IndexState;
  awaitingKey: boolean;
}

const storeMap = new Map<string, Client>();
/** Bounds one background peer-build wait and how long expiry waits for an open key build; fixed because KeyvMongo serves traffic unindexed and retries later. */
const KEYV_INDEX_PEER_DEADLINE_MS = 60_000;
/** Prevents transient index errors from restarting failed builds on every cache read or write; fixed because background cache indexing needs no operator setting. */
const KEYV_INDEX_RETRY_COOLDOWN_MS = 60_000;
const storeIndexState = new WeakMap<Collection, StoreIndexState>();

const getIndexState = (store: Collection): StoreIndexState => {
  let state = storeIndexState.get(store);
  if (!state) {
    state = {
      key: { inFlight: null, retryAfter: 0 },
      expiry: { inFlight: null, retryAfter: 0 },
      awaitingKey: false,
    };
    storeIndexState.set(store, state);
  }
  return state;
};

const launchIndex = (
  slot: IndexState,
  build: () => Promise<unknown>,
  warnMessage: string,
): Promise<void> | null => {
  if (slot.inFlight || slot.retryAfter > Date.now()) {
    return null;
  }
  const task = build()
    .then(
      () => {
        slot.retryAfter = Infinity;
      },
      (error: unknown) => {
        slot.retryAfter = isPermanentIndexError(error)
          ? Infinity
          : Date.now() + KEYV_INDEX_RETRY_COOLDOWN_MS;
        logger.warn(warnMessage, error);
      },
    )
    .finally(() => {
      if (slot.inFlight === task) {
        slot.inFlight = null;
      }
    });
  slot.inFlight = task;
  return task;
};

/** Whether every lookup by `key` can use this index. */
const servesKey = ({
  key,
  sparse,
  hidden,
  collation,
  partialFilterExpression,
}: IndexDescriptionInfo): boolean =>
  key.key === 1 &&
  Object.keys(key).length === 1 &&
  !sparse &&
  !hidden &&
  !collation &&
  !partialFilterExpression;

/**
 * Throws the refusal of our index on `key`, unless another one serves the same lookups. An older
 * version may have left a unique `key_1`, which makes the database refuse ours.
 */
async function acceptExisting(store: Collection, refusal: unknown): Promise<void> {
  const existing = await store.indexes().catch((checkError: unknown) => {
    if (isTransientTopologyError(checkError)) throw checkError;
    return [];
  });
  if (!existing.some(servesKey)) throw refusal;
}

class KeyvMongoCustom extends EventEmitter {
  private opts: KeyvMongoOptions;
  public ttlSupport: boolean;
  public namespace?: string;

  constructor(options: KeyvMongoOptions = {}) {
    super();

    this.opts = {
      url: 'mongodb://127.0.0.1:27017',
      collection: 'keyv',
      ...options,
    };

    this.ttlSupport = false;
  }

  // Helper to access the store WITHOUT storing a promise on the instance
  private async _getClient(): Promise<Client> {
    const storeKey = `${this.opts.collection}:${this.opts.useGridFS ? 'gridfs' : 'collection'}`;

    // If we already have the store initialized, return it directly
    if (storeMap.has(storeKey)) {
      const existing = storeMap.get(storeKey)!;
      if (!this.opts.useGridFS && mongoose.connection.config?.autoIndex !== false) {
        this.ensureStoreIndexes(existing.store, this.opts.collection || 'keyv');
      }
      return existing;
    }

    // Check mongoose connection state
    if (mongoose.connection.readyState !== 1) {
      throw new Error('Mongoose connection not ready. Ensure connectDb() is called first.');
    }

    try {
      const db = mongoose.connection.db as unknown as Db | undefined;
      if (!db) {
        throw new Error('MongoDB database not available');
      }

      let client: Client;

      if (this.opts.useGridFS) {
        const bucket = new GridFSBucket(db, {
          readPreference: this.opts.readPreference,
          bucketName: this.opts.collection,
        });
        const store = db.collection(`${this.opts.collection}.files`);
        client = { bucket, store, db };
      } else {
        const collection = this.opts.collection || 'keyv';
        const store = db.collection(collection);
        client = { store, db };
        /** Every read and upsert filters on `key`; unindexed, each one scans the collection.
         *  Built in the background, and skipped when the deployment disables auto indexing. */
        if (mongoose.connection.config?.autoIndex !== false) {
          this.ensureStoreIndexes(store, collection);
        }
      }

      storeMap.set(storeKey, client);
      return client;
    } catch (error) {
      this.emit('error', error);
      throw error;
    }
  }

  async get(key: string): Promise<unknown> {
    const client = await this._getClient();

    if (this.opts.useGridFS && this.isGridFSClient(client)) {
      await client.store.updateOne(
        {
          filename: key,
        },
        {
          $set: {
            'metadata.lastAccessed': new Date(),
          },
        },
      );

      const stream = client.bucket.openDownloadStreamByName(key);

      return new Promise((resolve) => {
        const resp: Uint8Array[] = [];
        stream.on('error', () => {
          resolve(undefined);
        });

        stream.on('end', () => {
          const data = Buffer.concat(resp).toString('utf8');
          resolve(data);
        });

        stream.on('data', (chunk: Uint8Array) => {
          resp.push(chunk);
        });
      });
    }

    const document = await client.store.findOne({ key: { $eq: key } });

    if (!document) {
      return undefined;
    }

    return document.value;
  }

  async getMany(keys: string[]): Promise<unknown[]> {
    const client = await this._getClient();

    if (this.opts.useGridFS) {
      const promises = [];
      for (const key of keys) {
        promises.push(this.get(key));
      }

      const values = await Promise.allSettled(promises);
      const data: unknown[] = [];
      for (const value of values) {
        data.push(value.status === 'fulfilled' ? value.value : undefined);
      }

      return data;
    }

    const values = await client.store
      .find({ key: { $in: keys } })
      .project({ _id: 0, value: 1, key: 1 })
      .toArray();

    const results: unknown[] = [...keys];
    let i = 0;
    for (const key of keys) {
      const rowIndex = values.findIndex((row) => row.key === key);
      results[i] = rowIndex > -1 ? values[rowIndex].value : undefined;
      i++;
    }

    return results;
  }

  async set(key: string, value: string, ttl?: number): Promise<unknown> {
    const client = await this._getClient();
    const expiresAt = typeof ttl === 'number' ? new Date(Date.now() + ttl) : null;

    if (this.opts.useGridFS && this.isGridFSClient(client)) {
      const stream = client.bucket.openUploadStream(key, {
        metadata: {
          expiresAt,
          lastAccessed: new Date(),
        },
      });

      return new Promise((resolve) => {
        stream.on('finish', () => {
          resolve(stream);
        });
        stream.end(value);
      });
    }

    await client.store.updateOne(
      { key: { $eq: key } },
      { $set: { key, value, expiresAt } },
      { upsert: true },
    );
  }

  async delete(key: string): Promise<boolean> {
    const client = await this._getClient();

    if (this.opts.useGridFS && this.isGridFSClient(client)) {
      try {
        const bucket = new GridFSBucket(client.db, {
          bucketName: this.opts.collection,
        });
        const files = await bucket.find({ filename: key }).toArray();
        if (files.length > 0) {
          await client.bucket.delete(files[0]._id);
        }
        return true;
      } catch {
        return false;
      }
    }

    const object = await client.store.deleteOne({ key: { $eq: key } });
    return object.deletedCount > 0;
  }

  async deleteMany(keys: string[]): Promise<boolean> {
    const client = await this._getClient();

    if (this.opts.useGridFS && this.isGridFSClient(client)) {
      const bucket = new GridFSBucket(client.db, {
        bucketName: this.opts.collection,
      });
      const files = await bucket.find({ filename: { $in: keys } }).toArray();
      if (files.length === 0) {
        return false;
      }

      await Promise.all(files.map(async (file) => client.bucket.delete(file._id)));
      return true;
    }

    const object = await client.store.deleteMany({ key: { $in: keys } });
    return object.deletedCount > 0;
  }

  async clear(): Promise<void> {
    const client = await this._getClient();

    if (this.opts.useGridFS && this.isGridFSClient(client)) {
      try {
        await client.bucket.drop();
      } catch (error: unknown) {
        // Throw error if not "namespace not found" error
        const errorCode =
          error instanceof Error && 'code' in error ? (error as { code?: number }).code : undefined;
        if (errorCode !== 26) {
          throw error;
        }
      }
    }

    await client.store.deleteMany({
      key: { $regex: this.namespace ? `^${this.namespace}:*` : '' },
    });
  }

  async has(key: string): Promise<boolean> {
    const client = await this._getClient();
    const filter = { [this.opts.useGridFS ? 'filename' : 'key']: { $eq: key } };
    const document = await client.store.countDocuments(filter, { limit: 1 });
    return document !== 0;
  }

  // No-op disconnect
  async disconnect(): Promise<boolean> {
    // This is a no-op since we don't want to close the shared mongoose connection
    return true;
  }

  private ensureStoreIndexes(store: Collection, collection: string): void {
    const state = getIndexState(store);
    const options = { peerBuildDeadlineMs: KEYV_INDEX_PEER_DEADLINE_MS };
    const startExpiry = () => {
      launchIndex(
        state.expiry,
        () =>
          buildIndexWithRetry(
            () => store.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
            `KeyvMongo "${collection}" expiry index`,
            options,
          ),
        `[KeyvMongo] Could not add expiry index to "${collection}"`,
      );
    };

    /** Build key before expiry so single-index-build engines (DocumentDB) stay serialized normally. */
    const keyTask = launchIndex(
      state.key,
      () =>
        buildIndexWithRetry(
          () => store.createIndex({ key: 1 }).catch((error) => acceptExisting(store, error)),
          `KeyvMongo "${collection}" key index`,
          options,
        ),
      `[KeyvMongo] Could not index "${collection}" by key`,
    );

    if (!keyTask) {
      if (!state.awaitingKey) {
        startExpiry();
      }
      return;
    }

    if (state.expiry.inFlight || state.expiry.retryAfter === Infinity) {
      return;
    }

    state.awaitingKey = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, KEYV_INDEX_PEER_DEADLINE_MS);
      timer.unref?.();
    });
    void Promise.race([keyTask, deadline]).then(() => {
      clearTimeout(timer);
      state.awaitingKey = false;
      startExpiry();
    });
  }

  private isGridFSClient(client: Client): client is GridFSClient {
    return (client as GridFSClient).bucket != null;
  }
}

const keyvMongo: KeyvMongoCustom = new KeyvMongoCustom({
  collection: 'logs',
});

keyvMongo.on('error', (err) => logger.error('KeyvMongo connection error:', err));

export default keyvMongo;

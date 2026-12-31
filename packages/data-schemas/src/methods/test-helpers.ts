import { MongoMemoryReplSet, MongoMemoryServer } from 'mongodb-memory-server';
import { gptVariantBase, gptPointReleaseFamily } from 'librechat-data-provider';

/** Fail promptly if an operation settles without reaching the expected pause. */
export function waitForPause<T>(pause: Promise<void>, operation: Promise<T>): Promise<void> {
  return Promise.race([
    pause,
    operation.then(() => {
      throw new Error('Operation completed before reaching its pause');
    }),
  ]);
}

const writes = [
  'insertOne',
  'insertMany',
  'bulkWrite',
  'updateOne',
  'updateMany',
  'findOneAndUpdate',
  'findOneAndDelete',
  'replaceOne',
  'deleteOne',
  'deleteMany',
] as const;
export interface DatabaseWrite {
  name: (typeof writes)[number] | 'findOne';
  collection: string;
  args: unknown[];
}
type Hook = (write: DatabaseWrite) => Promise<void> | void;

/** Runs a hook around every write of the driver; nothing above the driver is replaced. */
export function interceptWrites(
  mongoose: typeof import('mongoose'),
  { before, after }: { before?: Hook; after?: Hook },
  names: readonly DatabaseWrite['name'][] = writes,
): () => void {
  const prototype = mongoose.mongo.Collection.prototype;
  const originals = names.map((name) => [name, prototype[name]] as const);
  for (const [name, original] of originals)
    Object.defineProperty(prototype, name, {
      configurable: true,
      writable: true,
      async value(this: { collectionName: string }, ...args: unknown[]) {
        const write = { name, collection: this.collectionName, args };
        await before?.(write);
        const result: unknown = await Reflect.apply(original, this, args);
        await after?.(write);
        return result;
      },
    });
  return () => {
    for (const [name, value] of originals)
      Object.defineProperty(prototype, name, { configurable: true, writable: true, value });
  };
}

/** Applies the next insert of a config document, then reports the error a dropped connection gives. */
export function loseNextConfigCreate(mongoose: typeof import('mongoose')): void {
  const collection = mongoose.models.Config.collection;
  const findOneAndUpdate = collection.findOneAndUpdate.bind(collection);
  jest.spyOn(collection, 'findOneAndUpdate').mockImplementationOnce((async (
    ...args: Parameters<typeof findOneAndUpdate>
  ) => {
    await findOneAndUpdate(...args);
    throw new mongoose.mongo.MongoNetworkError('connection reset after the write was applied');
  }) as unknown as typeof collection.findOneAndUpdate);
}

/** Leaves out of duplicate-key errors what Amazon DocumentDB does not send: the clashing fields. */
export function hideClashingFields(mongoose: typeof import('mongoose')): () => void {
  const { prototype } = mongoose.mongo.MongoServerError;
  const names = ['keyPattern', 'keyValue'] as const;
  for (const name of names)
    Object.defineProperty(prototype, name, { configurable: true, get: () => undefined, set() {} });
  return () => {
    for (const name of names) Reflect.deleteProperty(prototype, name);
  };
}

/** Ends the process right behind its `last` write. False when the work made fewer writes. */
export async function stopAfter(
  mongoose: typeof import('mongoose'),
  last: number,
  work: () => Promise<unknown>,
): Promise<boolean> {
  let count = 0;
  const restore = interceptWrites(mongoose, {
    before: () => {
      if (count >= last) throw new Error('Server stopped');
    },
    after: () => {
      if (++count >= last) throw new Error('Server stopped');
    },
  });
  await work().catch((error: Error) => {
    if (error.message !== 'Server stopped') throw error;
  });
  restore();
  return count >= last;
}

/**
 * Runs `event` right before write number `index` of the work, and ends the process of the work
 * `last` writes later. With `reads`, the index also counts reads of a single row. Says whether
 * the work came that far.
 */
export async function overtaken<T>(
  mongoose: typeof import('mongoose'),
  index: number,
  last: number,
  event: () => Promise<unknown>,
  work: () => Promise<T>,
  { reads = false }: { reads?: boolean } = {},
): Promise<{
  ran: boolean;
  stopped: boolean;
  outcome: { result: T } | { error: string };
}> {
  let phase: 'before' | 'during' | 'after' = 'before';
  let count = 0;
  let done = 0;
  let happened: Promise<unknown> | undefined;
  const halt = () => {
    if (phase === 'after' && done >= last) throw new Error('Server stopped');
  };
  const hooks = {
    before: async () => {
      halt();
      if (phase !== 'before' || ++count !== index) return;
      phase = 'during';
      happened = event();
      await happened;
      phase = 'after';
    },
    after: ({ name }: DatabaseWrite) => {
      if (phase === 'after' && name !== 'findOne') done++;
      halt();
    },
  };
  const restore = interceptWrites(mongoose, hooks, reads ? [...writes, 'findOne'] : writes);
  const outcome = await work().then(
    (result) => ({ result }),
    (error: Error) => ({ error: error.message }),
  );
  restore();
  // The work can end while the event still runs: a read beside the one it interrupted may fail
  // first and end a `Promise.all`. Its error, if any, has already reached that interrupted call.
  await happened?.catch(() => undefined);
  return { ran: count >= index, stopped: done >= last, outcome };
}

/**
 * Runs the work up to its read or write number `index` and leaves it there until `resume`.
 * `paused` is false when the work ended before.
 */
export async function pauseAt<T>(
  mongoose: typeof import('mongoose'),
  index: number,
  work: () => Promise<T>,
): Promise<{ paused: boolean; resume: () => Promise<T> }> {
  let count = 0;
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let reach = () => {};
  const reached = new Promise<true>((resolve) => {
    reach = () => resolve(true);
  });
  const restore = interceptWrites(
    mongoose,
    {
      before: async () => {
        if (++count !== index) return;
        reach();
        await gate;
      },
    },
    [...writes, 'findOne'],
  );
  const running = work();
  const paused = await Promise.race([reached, running.then(() => false)]);
  restore();
  return {
    paused,
    resume: () => {
      release();
      return running;
    },
  };
}

/**
 * Captures the current rows of `collections` and returns a fast reset that restores that exact
 * database state in parallel without re-running multi-step setup writes on every loop iteration.
 */
export async function snapshotCollections(
  mongoose: typeof import('mongoose'),
  collections: readonly string[],
): Promise<() => Promise<void>> {
  const saved = await Promise.all(
    collections.map(async (name) => {
      const collection = mongoose.models[name].collection;
      return { collection, docs: await collection.find({}).toArray() };
    }),
  );
  return async () => {
    await Promise.all(
      saved.map(async ({ collection, docs }) => {
        await collection.deleteMany({});
        if (docs.length) await collection.insertMany(docs);
      }),
    );
  };
}

/** Starts a MongoDB of each kind. */
export const topologies: Record<
  'standalone' | 'replica set',
  () => Promise<{ uri: string; stop: () => Promise<unknown> }>
> = {
  standalone: async () => {
    const server = await MongoMemoryServer.create({ instance: { args: ['--nounixsocket'] } });
    return { uri: server.getUri(), stop: () => server.stop() };
  },
  'replica set': async () => {
    const server = await MongoMemoryReplSet.create({
      replSet: { count: 1 },
      instanceOpts: [{ args: ['--nounixsocket'] }],
    });
    return { uri: server.getUri(), stop: () => server.stop() };
  },
};

/**
 * Inlined utility functions previously imported from @librechat/api.
 * These are used only by test files in data-schemas.
 */

function findLongestKey(
  lowerModelName: string,
  tokensMap: Record<string, number | Record<string, number>>,
): string | undefined {
  const keys = Object.keys(tokensMap);
  let bestMatch: string | undefined;
  let bestLength = 0;
  for (let i = keys.length - 1; i >= 0; i--) {
    const key = keys[i];
    const lowerKey = key.toLowerCase();
    if (lowerKey.length <= bestLength) {
      continue;
    }
    const keyIndex = lowerModelName.indexOf(lowerKey);
    if (keyIndex === -1) {
      continue;
    }
    if (lowerKey.length === lowerModelName.length) {
      return key;
    }
    // A minor version must not match the beginning of a snapshot date.
    const nextCharacter = lowerModelName.charCodeAt(keyIndex + lowerKey.length);
    if (nextCharacter >= 48 && nextCharacter <= 57 && /\d$/.test(lowerKey)) {
      continue;
    }
    bestMatch = key;
    bestLength = lowerKey.length;
  }

  return bestMatch;
}

/**
 * Finds the longest matching key in a tokens/values map by substring match,
 * preferring the model segment of a vendor-prefixed id.
 *
 * Mirrors @librechat/api findMatchingPattern. Keep the two in step: this is the
 * function production injects into `createTxMethods`, so a divergence here means
 * the pricing tests stop describing real billing behavior.
 */
export function findMatchingPattern(
  modelName: string,
  tokensMap: Record<string, number | Record<string, number>>,
): string | undefined {
  const direct = findVendorAwarePattern(modelName, tokensMap);
  if (direct != null) {
    return direct;
  }
  const base = gptVariantBase(modelName);
  const release = base == null ? undefined : findVendorAwarePattern(base, tokensMap);
  if (release != null) {
    return release;
  }
  const family = gptPointReleaseFamily(base ?? modelName);
  return family == null ? undefined : findVendorAwarePattern(family, tokensMap);
}

function findVendorAwarePattern(
  modelName: string,
  tokensMap: Record<string, number | Record<string, number>>,
): string | undefined {
  const lowerModelName = modelName.toLowerCase();
  const slashIndex = lowerModelName.lastIndexOf('/');
  if (slashIndex === -1) {
    return findLongestKey(lowerModelName, tokensMap);
  }

  const fullMatch = findLongestKey(lowerModelName, tokensMap);
  if (fullMatch != null && fullMatch.includes('/')) {
    return fullMatch;
  }
  return findLongestKey(lowerModelName.slice(slashIndex + 1), tokensMap) ?? fullMatch;
}

/**
 * Matches a model name to a canonical key. When no maxTokensMap is available
 * (as in data-schemas tests), returns the model name as-is.
 *
 * Inlined from @librechat/api matchModelName (simplified for test use)
 */
export function matchModelName(modelName: string, _endpoint?: string): string | undefined {
  if (typeof modelName !== 'string') {
    return undefined;
  }
  return modelName;
}

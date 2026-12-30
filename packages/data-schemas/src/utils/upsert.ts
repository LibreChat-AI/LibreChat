import type { AnyBulkWriteOperation, BulkWriteOptions, BulkWriteResult, Collection } from 'mongodb';
import { duplicateKeyFields } from './duplicateKey';

const ATTEMPTS = 3;
const INSTALLED = Symbol.for('librechat.upsert.retry');
const SINGLE = ['updateOne', 'replaceOne', 'findOneAndUpdate', 'findOneAndReplace'] as const;

type Mongoose = typeof import('mongoose');
type Options = {
  upsert?: boolean;
  session?: { inTransaction(): boolean } | null;
};

function isPlain(value: unknown): value is Record<string, unknown> {
  if (value == null || typeof value !== 'object') {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isEquality(value: unknown): boolean {
  if (value === undefined || value instanceof RegExp) {
    return false;
  }
  const operators = isPlain(value) ? Object.keys(value).filter((key) => key.startsWith('$')) : [];
  return operators.length === 0 || (operators.length === 1 && operators[0] === '$eq');
}

/** The fields a filter holds to one value each, or null when it asks for anything else. */
function equalFields(filter: unknown): string[] | null {
  if (!isPlain(filter)) {
    return null;
  }
  const fields: string[] = [];
  for (const [key, value] of Object.entries(filter)) {
    if (key === '$and' && Array.isArray(value)) {
      for (const part of value) {
        const inner = equalFields(part);
        if (!inner) return null;
        fields.push(...inner);
      }
    } else if (key.startsWith('$') || !isEquality(value)) {
      return null;
    } else {
      fields.push(key);
    }
  }
  return fields;
}

/**
 * Whether an upsert was refused because another writer made the same row between its search and
 * its insert. That row then has every value the upsert searched by, as all of them are part of the
 * index that refused it, so the same upsert finds it. An index with a chosen name does not say its
 * fields where the server sends only the name, and is taken for one of these.
 */
function lostRace(error: unknown, filter: unknown): boolean {
  const index = duplicateKeyFields(error);
  const fields = index && equalFields(filter);
  if (!index || !fields?.length) {
    return false;
  }
  return index.length === 0 || fields.every((field) => index.includes(field));
}

/** The filter of an upsert that may run again. `updateMany` may not, as it can fail after some rows changed. */
function upsertFilter(operation: AnyBulkWriteOperation): unknown {
  if ('updateOne' in operation) return operation.updateOne.upsert && operation.updateOne.filter;
  if ('replaceOne' in operation) return operation.replaceOne.upsert && operation.replaceOne.filter;
  return undefined;
}

const move = (ids: Record<number, unknown>, at: (index: number) => number) =>
  Object.fromEntries(Object.entries(ids).map(([index, id]) => [at(Number(index)), id]));

/** Adds what the operations before a refusal did to the result of the ones that ran again. */
function add(
  before: BulkWriteResult,
  after: BulkWriteResult,
  at: (index: number) => number,
): BulkWriteResult {
  return Object.assign(after, {
    insertedCount: before.insertedCount + after.insertedCount,
    matchedCount: before.matchedCount + after.matchedCount,
    modifiedCount: before.modifiedCount + after.modifiedCount,
    deletedCount: before.deletedCount + after.deletedCount,
    upsertedCount: before.upsertedCount + after.upsertedCount,
    upsertedIds: { ...before.upsertedIds, ...move(after.upsertedIds, at) },
    insertedIds: { ...before.insertedIds, ...move(after.insertedIds, at) },
  });
}

/**
 * Runs an upsert again when another writer made its row first, for every collection of this
 * driver. MongoDB does so inside the server when the filter names exactly the fields of the index.
 * Amazon DocumentDB never does, and gives the caller a duplicate-key error instead. A refused
 * upsert of one row changed nothing, so running it again is the same as having asked a moment
 * later. `updateMany` can be refused after it changed some rows, and never runs again. A
 * transaction ends with the refusal, and is left to its owner.
 */
export function retryUpserts(mongoose: Mongoose): void {
  const prototype = mongoose.mongo.Collection.prototype;
  if (Object.prototype.hasOwnProperty.call(prototype, INSTALLED)) {
    return;
  }
  Object.defineProperty(prototype, INSTALLED, { value: true });

  for (const name of SINGLE) {
    const original = prototype[name];
    Object.defineProperty(prototype, name, {
      configurable: true,
      writable: true,
      async value(
        this: Collection,
        ...args: [filter: unknown, change: unknown, options?: Options]
      ) {
        const [filter, , options] = args;
        for (let attempt = 1; ; attempt++) {
          try {
            return await Reflect.apply(original, this, args);
          } catch (error) {
            const final = !options?.upsert || attempt === ATTEMPTS;
            if (final || options.session?.inTransaction() || !lostRace(error, filter)) throw error;
          }
        }
      },
    });
  }

  const { bulkWrite } = prototype;
  const { MongoBulkWriteError } = mongoose.mongo;
  const run = async (
    collection: Collection,
    operations: readonly AnyBulkWriteOperation[],
    options: BulkWriteOptions | undefined,
    attempt: number,
  ): Promise<BulkWriteResult> => {
    try {
      return await bulkWrite.call(collection, operations, options);
    } catch (error) {
      if (
        attempt === ATTEMPTS ||
        options?.session?.inTransaction() ||
        !(error instanceof MongoBulkWriteError) ||
        error.result.getWriteConcernError()
      ) {
        throw error;
      }
      const refusals = [error.writeErrors].flat();
      const lost = refusals.every((refusal) =>
        lostRace(refusal, upsertFilter(operations[refusal.index])),
      );
      if (!refusals.length || !lost) throw error;
      /** In order, nothing after the refused one ran. Out of order, all the others did. */
      const left =
        options?.ordered === false
          ? refusals.map(({ index }) => index)
          : operations.map((_, index) => index).slice(refusals[0].index);
      const at = (index: number): number => left[index];
      try {
        const rest = left.map((index) => operations[index]);
        return add(error.result, await run(collection, rest, options, attempt + 1), at);
      } catch (failure) {
        if (failure instanceof MongoBulkWriteError) {
          for (const refusal of [failure.writeErrors].flat()) {
            refusal.err.index = at(refusal.index);
          }
          add(error.result, failure.result, at);
        }
        throw failure;
      }
    }
  };
  Object.defineProperty(prototype, 'bulkWrite', {
    configurable: true,
    writable: true,
    value(
      this: Collection,
      operations: readonly AnyBulkWriteOperation[],
      options?: BulkWriteOptions,
    ) {
      return run(this, operations, options, 1);
    },
  });
}

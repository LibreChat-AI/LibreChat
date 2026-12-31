import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import type { Collection, MongoBulkWriteError } from 'mongodb';
import { hideClashingFields } from '~/methods/test-helpers';

type Row = { user: string; name?: string; place?: number; count?: number };

const prototype = mongoose.mongo.Collection.prototype;
const native = {
  updateOne: prototype.updateOne,
  replaceOne: prototype.replaceOne,
  updateMany: prototype.updateMany,
  findOneAndUpdate: prototype.findOneAndUpdate,
  findOneAndReplace: prototype.findOneAndReplace,
  bulkWrite: prototype.bulkWrite,
};

/** What the next calls meet before they reach the server. One may change what is sent. */
let races: Array<(args: unknown[]) => Promise<unknown> | void> = [];
let calls = 0;
let mongo: MongoMemoryReplSet;
let rows: Collection<Row>;

const insert = (row: Row): Promise<unknown> => rows.insertOne({ ...row });

beforeAll(async () => {
  for (const [name, original] of Object.entries(native)) {
    Object.defineProperty(prototype, name, {
      configurable: true,
      writable: true,
      async value(this: Collection, ...args: unknown[]) {
        calls++;
        await races.shift()?.(args);
        return Reflect.apply(original, this, args);
      },
    });
  }
  const { retryUpserts } = await import('./upsert');
  retryUpserts(mongoose);
  retryUpserts(mongoose);
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongo.getUri());
  rows = mongoose.connection.collection<Row>('rows');
  await rows.createIndex({ user: 1, name: 1 }, { unique: true });
  await rows.createIndex(
    { user: 1, place: 1 },
    { unique: true, name: 'chosen', partialFilterExpression: { place: { $exists: true } } },
  );
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
  for (const [name, value] of Object.entries(native)) {
    Object.defineProperty(prototype, name, { configurable: true, writable: true, value });
  }
});

beforeEach(async () => {
  races = [];
  await rows.deleteMany({});
  calls = 0;
});

describe.each([
  ['the clashing fields', false],
  ['only the index name', true],
])('an upsert that another writer overtakes, on a server that sends %s', (_sent, hidden) => {
  let show: (() => void) | undefined;
  beforeEach(() => {
    show = hidden ? hideClashingFields(mongoose) : undefined;
  });
  afterEach(() => show?.());

  const row = { user: 'ada', name: 'x' };
  /** The other writer's row appears, and the server refuses this insert because of it. */
  const overtaken = async () => {
    await insert(row);
    await insert(row);
  };

  it.each([
    ['updateOne', () => rows.updateOne(row, { $inc: { count: 1 } }, { upsert: true })],
    ['replaceOne', () => rows.replaceOne(row, { ...row, count: 1 }, { upsert: true })],
    [
      'findOneAndUpdate',
      () => rows.findOneAndUpdate(row, { $inc: { count: 1 } }, { upsert: true }),
    ],
    [
      'findOneAndReplace',
      () => rows.findOneAndReplace(row, { ...row, count: 1 }, { upsert: true }),
    ],
  ])('updates the row that is there now: %s', async (_name, write) => {
    races = [overtaken];
    await write();
    expect(calls).toBe(2);
    expect(await rows.find({}, { projection: { _id: 0 } }).toArray()).toEqual([
      { ...row, count: 1 },
    ]);
  });

  it('accepts a filter that names only some fields of the index, or joins them', async () => {
    races = [overtaken];
    const filter = { $and: [{ user: { $eq: 'ada' } }, { name: 'x' }] };
    expect(await rows.updateOne(filter, { $set: { count: 1 } }, { upsert: true })).toMatchObject({
      matchedCount: 1,
      upsertedCount: 0,
    });
    expect(calls).toBe(2);
  });

  it('gives up when it is overtaken again and again', async () => {
    races = [overtaken, () => insert(row), () => insert(row), () => insert(row)];
    await expect(
      rows.updateOne(row, { $inc: { count: 1 } }, { upsert: true }),
    ).rejects.toMatchObject({ code: 11000 });
    expect(calls).toBe(3);
  });

  it.each([
    ['is no upsert', row, false],
    ['searches by more than the index', { ...row, count: 5 }, true],
    ['searches by a range', { ...row, name: { $gte: 'x' } }, true],
    ['searches by a choice', { ...row, $or: [{ count: 1 }, { count: 2 }] }, true],
  ])('passes the refusal on when the write %s', async (_why, filter, upsert) => {
    races = [overtaken];
    await expect(rows.updateOne(filter, { $inc: { count: 1 } }, { upsert })).rejects.toMatchObject({
      code: 11000,
    });
    expect(calls).toBe(1);
  });

  it('never repeats an update of many rows, some of which may have changed', async () => {
    for (const place of [1, 4, 5]) await insert({ user: 'ada', name: `at ${place}`, place });
    const move = { $inc: { place: 1 } };
    const places = async () => (await rows.find().sort({ place: 1 }).toArray()).map((r) => r.place);

    await expect(rows.updateMany({ user: 'ada' }, move, { upsert: true })).rejects.toMatchObject({
      code: 11000,
    });
    expect(calls).toBe(1);
    expect(await places()).toEqual([2, 4, 5]);

    const many = { updateMany: { filter: { user: 'ada' }, update: move, upsert: true } };
    await rows.updateOne({ place: 2 }, { $set: { place: 1 } });
    calls = 0;
    await expect(rows.bulkWrite([many])).rejects.toMatchObject({ code: 11000 });
    expect(calls).toBe(1);
    expect(await places()).toEqual([2, 4, 5]);
  });

  it('leaves a transaction to its owner', async () => {
    const session = await mongoose.startSession();
    try {
      session.startTransaction();
      races = [overtaken];
      await expect(
        rows.updateOne(row, { $inc: { count: 1 } }, { upsert: true, session }),
      ).rejects.toMatchObject({ code: 11000 });
      expect(calls).toBe(1);
    } finally {
      await session.abortTransaction();
      await session.endSession();
    }
  });
});

describe('a bulk write with an upsert that another writer overtakes', () => {
  const upsert = (name: string) => ({
    updateOne: { filter: { user: 'ada', name }, update: { $inc: { count: 1 } }, upsert: true },
  });
  const create = (name: string) => ({ insertOne: { document: { user: 'ada', name } } });
  const stored = async () =>
    (await rows.find().sort({ name: 1 }).toArray()).map(({ name, count }) => [name, count]);

  /** The rows are made first, and their upserts go out as the inserts the server makes of them. */
  const overtake = (...names: string[]) => {
    races = [
      async (args) => {
        for (const name of names) await insert({ user: 'ada', name });
        const [operations] = args as [Array<ReturnType<typeof upsert> | ReturnType<typeof create>>];
        args[0] = operations.map((operation) =>
          'updateOne' in operation && names.includes(operation.updateOne.filter.name)
            ? create(operation.updateOne.filter.name)
            : operation,
        );
      },
    ];
  };

  it.each([true, false])('runs again only what did not run (ordered: %s)', async (ordered) => {
    overtake('b');
    const result = await rows.bulkWrite([create('a'), upsert('b'), upsert('c')], { ordered });
    expect(result).toMatchObject({ insertedCount: 1, matchedCount: 1, upsertedCount: 1 });
    expect(Object.keys(result.upsertedIds)).toEqual(['2']);
    expect(calls).toBe(2);
    expect(await stored()).toEqual([
      ['a', undefined],
      ['b', 1],
      ['c', 1],
    ]);
  });

  it('passes on a bulk write that was also refused for another reason', async () => {
    await insert({ user: 'ada', name: 'a' });
    overtake('b');
    await expect(
      rows.bulkWrite([create('a'), upsert('b')], { ordered: false }),
    ).rejects.toMatchObject({ code: 11000 });
    expect(calls).toBe(1);
  });

  it('tells of a later refusal where it was and what was written before it', async () => {
    await insert({ user: 'ada', name: 'd' });
    overtake('b');
    const error = await rows
      .bulkWrite([create('a'), upsert('b'), upsert('c'), create('d')])
      .catch((failure: unknown) => failure);
    expect(error).toMatchObject({
      code: 11000,
      insertedCount: 1,
      matchedCount: 1,
      modifiedCount: 1,
      upsertedCount: 1,
    });
    const { insertedIds, upsertedIds } = (error as MongoBulkWriteError).result;
    expect(Object.keys(insertedIds)).toContain('0');
    expect(Object.keys(upsertedIds)).toEqual(['2']);
    expect([(error as MongoBulkWriteError).writeErrors].flat().map(({ index }) => index)).toEqual([
      3,
    ]);
    expect(await stored()).toContainEqual(['b', 1]);
  });
});

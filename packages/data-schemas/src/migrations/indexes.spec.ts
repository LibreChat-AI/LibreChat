import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { buildMissingIndexes, prepareIndexes } from './indexes';
import { createIndexesWithRetry } from '~/utils/retry';
import { createModels } from '~/models';
import logger from '~/config/winston';

const recheckMs = 1;
/** The indexes of the collection for bans, which has no model. */
const LOGS = 2;
let mongo: MongoMemoryServer;
let owners: Array<(typeof mongoose.models)[string]>;
let warn: jest.SpyInstance;
let error: jest.SpyInstance;

const db = () => mongoose.connection.db!;
const names = async (name: string) =>
  (await db().collection(name).indexes()).map((index) => index.name);
/** The database with this one model. */
const only = (name: string) => ({
  models: { [name]: mongoose.models[name] },
  connection: mongoose.connection,
});
const said = (spy: jest.SpyInstance) => spy.mock.calls.map(([line]) => String(line));

/** Index builds, by collection, as the server gets them. */
function builds(): Array<{ collection: string; background?: boolean }> {
  const seen: Array<{ collection: string; background?: boolean }> = [];
  for (const { collection } of owners) {
    const build = collection.createIndex.bind(collection);
    jest.spyOn(collection, 'createIndex').mockImplementation(async (keys, options) => {
      seen.push({ collection: collection.collectionName, background: options?.background });
      return build(keys, options);
    });
  }
  return seen;
}

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(`${mongo.getUri()}?readPreference=secondaryPreferred`);
  createModels(mongoose);
  owners = Object.values(mongoose.models).filter(({ schema }) => schema.indexes().length > 0);
}, 60_000);

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  await db().dropDatabase();
  jest.spyOn(logger, 'info').mockImplementation(() => logger);
  warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
  error = jest.spyOn(logger, 'error').mockImplementation(() => logger);
});

afterEach(() => jest.restoreAllMocks());

describe('prepareIndexes', () => {
  it('builds every declared index of an empty database, and finds it complete afterwards', async () => {
    await (
      await prepareIndexes(mongoose, { recheckMs })
    ).settled;

    const declared = owners.reduce((sum, { schema }) => sum + schema.indexes().length, 0);
    let present = 0;
    for (const { collection } of owners) {
      present += (await names(collection.collectionName)).filter((name) => name !== '_id_').length;
    }
    expect(present).toBe(declared);

    await Promise.all(
      owners.map(({ collection }) => db().collection(collection.collectionName).insertOne({})),
    );
    const seen = builds();
    await (
      await prepareIndexes(mongoose, { recheckMs })
    ).settled;
    expect(seen).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  }, 60_000);

  it('knows which collections are empty before the first document is written', async () => {
    const { settled } = await prepareIndexes(mongoose, { recheckMs });
    await db().collection('users').insertOne({ email: 'a@example.com' });
    await settled;
    expect(await names('users')).toContain('email_1_tenantId_1');
    expect(warn).not.toHaveBeenCalled();
  }, 60_000);

  it('builds nothing in a filled collection and says once what is missing and what to do', async () => {
    await (
      await prepareIndexes(mongoose, { recheckMs })
    ).settled;
    await db().collection('users').insertOne({ email: 'a@example.com' });
    await db().collection('users').dropIndex('email_1_tenantId_1');
    await db().collection('messages').insertOne({ messageId: '1' });
    await db().collection('messages').dropIndexes();
    const seen = builds();

    await (
      await prepareIndexes(mongoose, { recheckMs })
    ).settled;

    expect(seen.filter(({ collection }) => ['users', 'messages'].includes(collection))).toEqual([]);
    expect(await names('messages')).toEqual(['_id_']);
    const messages = mongoose.models.Message.schema.indexes().length;
    expect(warn).toHaveBeenCalledTimes(1);
    const [line] = said(warn);
    expect(line).toContain(`${messages + 1} database indexes are missing`);
    expect(line).toContain('users (1)');
    expect(line).toContain(`messages (${messages})`);
    expect(line).toContain('are unique');
    expect(line).toContain('npm run migrate:indexes');
  }, 60_000);

  it('says nothing when another server finishes the indexes meanwhile', async () => {
    await db().collection('users').insertOne({ email: 'a@example.com' });
    const { settled } = await prepareIndexes(only('User'), { recheckMs: 3_000 });
    await buildMissingIndexes(only('User'));
    await settled;
    expect(warn).not.toHaveBeenCalled();
  });

  it('lets two servers start at once on an empty database', async () => {
    const [first, second] = await Promise.all([
      prepareIndexes(mongoose, { recheckMs: 2_000 }),
      prepareIndexes(mongoose, { recheckMs: 2_000 }),
    ]);
    await Promise.all([first.settled, second.settled]);
    expect(await names('users')).toContain('email_1_tenantId_1');
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  }, 60_000);

  it('has an explicit build of the same model wait for its own', async () => {
    const { settled } = await prepareIndexes(only('User'), { recheckMs });
    await createIndexesWithRetry(mongoose.models.User);
    await settled;
    expect(error).not.toHaveBeenCalled();
  });

  it('leaves a collection alone that it cannot read', async () => {
    const { User } = mongoose.models;
    jest.spyOn(User.collection, 'findOne').mockRejectedValue(new Error('no'));
    jest.spyOn(User.collection, 'listIndexes').mockImplementation(() => {
      throw new Error('a@example.com');
    });
    const seen = builds();
    await (
      await prepareIndexes(only('User'), { recheckMs })
    ).settled;
    expect(seen).toEqual([]);
    expect(said(warn)).toEqual(['[indexes] The database indexes could not be checked (Error)']);
  });
});

describe('buildMissingIndexes', () => {
  it('builds what is missing one collection at a time with `background`, and again nothing', async () => {
    await db().collection('users').insertOne({ email: 'a@example.com' });
    await db().collection('messages').insertOne({ messageId: '1' });
    const seen = builds();

    const declared = owners.reduce((sum, { schema }) => sum + schema.indexes().length, 0);
    expect(await buildMissingIndexes(mongoose)).toEqual({ built: declared + LOGS, failed: 0 });
    expect(seen.every(({ background }) => background === true)).toBe(true);
    const order = seen.map(({ collection }) => collection);
    expect(order.filter((name, i) => name !== order[i - 1])).toHaveLength(new Set(order).size);

    expect(await buildMissingIndexes(mongoose)).toEqual({ built: 0, failed: 0 });
    expect(seen).toHaveLength(declared);
  }, 60_000);

  it('names an index that duplicates hold up, without a value, and builds it once they are gone', async () => {
    const users = db().collection('users');
    await users.insertMany([{ email: 'a@example.com' }, { email: 'a@example.com' }]);
    const { User } = mongoose.models;

    const declared = User.schema.indexes().length;
    expect(await buildMissingIndexes(only('User'))).toEqual({
      built: declared - 1 + LOGS,
      failed: 1,
    });
    const [line] = said(error);
    expect(line).toContain('users: the index email_1_tenantId_1 was not built');
    expect(line).toContain('the same values in: email, tenantId');
    expect([...said(error), ...said(warn)].join()).not.toContain('a@example.com');

    await users.deleteOne({ email: 'a@example.com' });
    expect(await buildMissingIndexes(only('User'))).toEqual({ built: 1, failed: 0 });
    expect(await names('users')).toContain('email_1_tenantId_1');
  });

  it('tells apart indexes with the same keys', async () => {
    const files = db().collection('files');
    await buildMissingIndexes(only('File'));
    await files.dropIndex('project_file_picker');
    expect(await buildMissingIndexes(only('File'))).toEqual({ built: 1, failed: 0 });
  });

  it.each([
    ['Session', { expiration: 1 }, {}, 'an expiry date is not looked at'],
    ['User', { email: 1, tenantId: 1 }, {}, 'two accounts can have one address'],
    [
      'User',
      { email: 1, tenantId: 1 },
      { unique: true, partialFilterExpression: { provider: 'local' } },
      'it covers only some accounts',
    ],
  ])('says what is in the way of an index of %s: %j %j', async (name, keys, options, _why) => {
    const { collectionName } = mongoose.models[name].collection;
    const collection = db().collection(collectionName);
    await collection.insertOne({});
    await buildMissingIndexes(only(name));
    const [index] = (await collection.indexes()).filter(
      ({ key }) => JSON.stringify(key) === JSON.stringify(keys),
    );
    await collection.dropIndex(index.name!);
    await collection.createIndex(keys as { [key: string]: 1 }, options);

    await (
      await prepareIndexes(only(name), { recheckMs })
    ).settled;
    expect(said(warn)[0]).toContain(`${collectionName} (1)`);

    expect(await buildMissingIndexes(only(name))).toEqual({ built: 0, failed: 1 });
    expect(said(error)[0]).toContain(`${collectionName}: the index ${index.name} was not built`);
    expect(said(error)[0]).toContain('other options is in the way. Drop that one');

    await collection.dropIndex(index.name!);
    expect(await buildMissingIndexes(only(name))).toEqual({ built: 1, failed: 0 });
  });
});

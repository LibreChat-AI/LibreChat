import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { IndexOwner } from './indexes';
import { buildMissingIndexes, prepareIndexes } from './indexes';
import { createIndexesWithRetry } from '~/utils/retry';
import { createModels } from '~/models';
import logger from '~/config/winston';

const recheckMs = 1;
let mongo: MongoMemoryServer;
let owners: IndexOwner[];
let warn: jest.SpyInstance;
let error: jest.SpyInstance;

const db = () => mongoose.connection.db!;
const names = async (name: string) =>
  (await db().collection(name).indexes()).map((index) => index.name);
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
  owners = Object.values(createModels(mongoose)).filter(
    ({ schema }) => schema.indexes().length > 0,
  );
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
      await prepareIndexes(owners, { recheckMs })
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
      await prepareIndexes(owners, { recheckMs })
    ).settled;
    expect(seen).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  }, 60_000);

  it('knows which collections are empty before the first document is written', async () => {
    const { settled } = await prepareIndexes(owners, { recheckMs });
    await db().collection('users').insertOne({ email: 'a@example.com' });
    await settled;
    expect(await names('users')).toContain('email_1_tenantId_1');
    expect(warn).not.toHaveBeenCalled();
  }, 60_000);

  it('builds nothing in a filled collection and says once what is missing and what to do', async () => {
    await (
      await prepareIndexes(owners, { recheckMs })
    ).settled;
    await db().collection('users').insertOne({ email: 'a@example.com' });
    await db().collection('users').dropIndex('email_1_tenantId_1');
    await db().collection('messages').insertOne({ messageId: '1' });
    await db().collection('messages').dropIndexes();
    const seen = builds();

    await (
      await prepareIndexes(owners, { recheckMs })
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
    const { settled } = await prepareIndexes([mongoose.models.User], { recheckMs: 3_000 });
    await buildMissingIndexes([mongoose.models.User]);
    await settled;
    expect(warn).not.toHaveBeenCalled();
  });

  it('lets two servers start at once on an empty database', async () => {
    const [first, second] = await Promise.all([
      prepareIndexes(owners, { recheckMs: 2_000 }),
      prepareIndexes(owners, { recheckMs: 2_000 }),
    ]);
    await Promise.all([first.settled, second.settled]);
    expect(await names('users')).toContain('email_1_tenantId_1');
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  }, 60_000);

  it('has an explicit build of the same model wait for its own', async () => {
    const { settled } = await prepareIndexes([mongoose.models.User], { recheckMs });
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
      await prepareIndexes([User], { recheckMs })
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
    expect(await buildMissingIndexes(owners)).toEqual({ built: declared, failed: 0 });
    expect(seen.every(({ background }) => background === true)).toBe(true);
    const order = seen.map(({ collection }) => collection);
    expect(order.filter((name, i) => name !== order[i - 1])).toHaveLength(new Set(order).size);

    expect(await buildMissingIndexes(owners)).toEqual({ built: 0, failed: 0 });
    expect(seen).toHaveLength(declared);
  }, 60_000);

  it('names an index that duplicates hold up, without a value, and builds it once they are gone', async () => {
    const users = db().collection('users');
    await users.insertMany([{ email: 'a@example.com' }, { email: 'a@example.com' }]);
    const { User } = mongoose.models;

    const declared = User.schema.indexes().length;
    expect(await buildMissingIndexes([User])).toEqual({ built: declared - 1, failed: 1 });
    const [line] = said(error);
    expect(line).toContain('users: the index email_1_tenantId_1 was not built');
    expect(line).toContain('the same values in: email, tenantId');
    expect([...said(error), ...said(warn)].join()).not.toContain('a@example.com');

    await users.deleteOne({ email: 'a@example.com' });
    expect(await buildMissingIndexes([User])).toEqual({ built: 1, failed: 0 });
    expect(await names('users')).toContain('email_1_tenantId_1');
  });

  it('tells apart indexes with the same keys, and explains one that another index is in the way of', async () => {
    const files = db().collection('files');
    await buildMissingIndexes([mongoose.models.File]);
    await files.dropIndex('project_file_picker');
    expect(await buildMissingIndexes([mongoose.models.File])).toEqual({ built: 1, failed: 0 });

    await db().collection('users').createIndex({ email: 1, tenantId: 1 });
    expect(await buildMissingIndexes([mongoose.models.User])).toMatchObject({ failed: 1 });
    expect(said(error)[0]).toMatch(/the database refused it \(Index\w+\).*migrate:tenant-indexes/);
  });
});

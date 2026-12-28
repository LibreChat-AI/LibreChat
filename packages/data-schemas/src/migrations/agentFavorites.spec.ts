import mongoose from 'mongoose';
import { Collection } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { CommandStartedEvent, Document } from 'mongodb';
import {
  backfillAgentFavoriteCounts,
  warnOnUnbackfilledAgentFavoriteCounts,
} from './agentFavorites';
import logger from '~/config/winston';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

let mongoServer: MongoMemoryServer;

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri(), { monitorCommands: true });
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer?.stop();
});

beforeEach(async () => {
  await mongoose.connection.dropDatabase();
  jest.clearAllMocks();
});

const agents = () => mongoose.connection.db!.collection('agents');
const users = () => mongoose.connection.db!.collection('users');

const agent = (id: string, extra: Document = {}): Document => ({
  _id: new mongoose.Types.ObjectId(),
  id,
  name: id,
  ...extra,
});

const fan = (agentIds: unknown[], extra: Document = {}): Document => ({
  _id: new mongoose.Types.ObjectId(),
  email: `${new mongoose.Types.ObjectId()}@example.com`,
  favorites: agentIds.map((agentId) => ({ agentId })),
  ...extra,
});

/** The pause between passes exists for live writers; these tests have none. */
const backfill = (options: Parameters<typeof backfillAgentFavoriteCounts>[1] = {}) =>
  backfillAgentFavoriteCounts(mongoose.connection, { settleMs: 0, ...options });

const countOf = async (id: string, tenantId?: string) =>
  (await agents().findOne({ id, ...(tenantId ? { tenantId } : { tenantId: { $exists: false } }) }))
    ?.favoriteCount;

/** Every command the driver sends while `run` executes. */
const recordCommands = async (run: () => Promise<unknown>): Promise<CommandStartedEvent[]> => {
  const commands: CommandStartedEvent[] = [];
  const observe = (event: CommandStartedEvent) => commands.push(event);
  const client = mongoose.connection.getClient();
  client.on('commandStarted', observe);
  try {
    await run();
  } finally {
    client.off('commandStarted', observe);
  }
  return commands;
};

describe('backfillAgentFavoriteCounts', () => {
  it('repairs a stored null count even when the agent has no favourites', async () => {
    await agents().insertOne(agent('legacy', { favoriteCount: null }));
    expect(await backfill()).toEqual({ pending: 1, updated: 1 });
    expect(await countOf('legacy')).toBe(0);
    expect(await backfill()).toEqual({ pending: 0, updated: 0 });
  });

  it('stores the number of users who favourited each agent, zero for the rest', async () => {
    await agents().insertMany([agent('popular'), agent('liked'), agent('ignored')]);
    await users().insertMany([
      fan(['popular', 'liked']),
      fan(['popular']),
      fan(['popular']),
      fan([]),
    ]);

    const result = await backfill();

    expect(result).toEqual({ pending: 3, updated: 3 });
    expect([await countOf('popular'), await countOf('liked'), await countOf('ignored')]).toEqual([
      3, 1, 0,
    ]);
  });

  it('counts a user once however often they list an agent', async () => {
    await agents().insertOne(agent('once'));
    await users().insertMany([fan(['once', 'once', 'once']), fan(['once'])]);

    await backfill();

    expect(await countOf('once')).toBe(2);
  });

  it('keeps tenants apart when an agent id repeats across them', async () => {
    await agents().insertMany([
      agent('shared', { tenantId: 'a' }),
      agent('shared', { tenantId: 'b' }),
      agent('shared'),
    ]);
    await users().insertMany([
      fan(['shared'], { tenantId: 'a' }),
      fan(['shared'], { tenantId: 'b' }),
      fan(['shared'], { tenantId: 'b' }),
      fan(['shared']),
      fan(['shared']),
      fan(['shared']),
    ]);

    await backfill();

    expect([
      await countOf('shared', 'a'),
      await countOf('shared', 'b'),
      await countOf('shared'),
    ]).toEqual([1, 2, 3]);
  });

  it('treats a missing, null and empty tenant as the one tenantless tenant', async () => {
    await agents().insertMany([
      agent('shared'),
      agent('shared', { tenantId: null }),
      agent('shared', { tenantId: '' }),
      agent('shared', { tenantId: 'a' }),
    ]);
    await users().insertMany([
      fan(['shared']),
      fan(['shared'], { tenantId: null }),
      fan(['shared'], { tenantId: '' }),
      fan(['shared'], { tenantId: 'a' }),
    ]);

    await backfill();

    const counts = (await agents().find({ id: 'shared' }).toArray()).map((doc) => [
      doc.tenantId === undefined ? 'missing' : doc.tenantId,
      doc.favoriteCount,
    ]);
    expect(counts).toEqual(
      expect.arrayContaining([
        ['missing', 3],
        [null, 3],
        ['', 3],
        ['a', 1],
      ]),
    );
  });

  it('pauses between passes so an increment already in flight can land', async () => {
    await agents().insertOne(agent('a'));
    await users().insertOne(fan(['a']));

    const started = Date.now();
    await backfill({ settleMs: 200 });

    expect(Date.now() - started).toBeGreaterThanOrEqual(190);
  });

  it('ignores favourites that name no agent or name one that no longer exists', async () => {
    await agents().insertOne(agent('kept'));
    await users().insertMany([
      {
        _id: new mongoose.Types.ObjectId(),
        email: 'mixed@example.com',
        favorites: [
          { agentId: 'kept' },
          { agentId: 'gone' },
          { agentId: 42 },
          { agentId: '' },
          { model: 'gpt-4', endpoint: 'openAI' },
          { spec: 'a-spec' },
        ],
      },
      { _id: new mongoose.Types.ObjectId(), email: 'legacy@example.com', favorites: 'oops' },
      { _id: new mongoose.Types.ObjectId(), email: 'none@example.com' },
    ]);

    const result = await backfill();

    expect(result.updated).toBe(1);
    expect(await countOf('kept')).toBe(1);
    expect(await agents().countDocuments()).toBe(1);
  });

  it('repairs a count that is too high or too low and leaves a correct one alone', async () => {
    await agents().insertMany([
      agent('high', { favoriteCount: 9 }),
      agent('low', { favoriteCount: 0 }),
      agent('right', { favoriteCount: 1 }),
      agent('stale-zero', { favoriteCount: 4 }),
    ]);
    await users().insertMany([fan(['low', 'right']), fan(['low'])]);

    const result = await backfill();

    expect(result).toEqual({ pending: 3, updated: 3 });
    expect([
      await countOf('high'),
      await countOf('low'),
      await countOf('right'),
      await countOf('stale-zero'),
    ]).toEqual([0, 2, 1, 0]);
  });

  it('stamps a count that rises and not one that falls', async () => {
    await agents().insertMany([
      agent('up', { favoriteCount: 0 }),
      agent('fresh'),
      agent('down', { favoriteCount: 3 }),
    ]);
    await users().insertMany([fan(['up', 'fresh'])]);
    const before = Date.now();

    await backfill();

    const stamp = async (id: string) =>
      (await agents().findOne({ id }))?.favoriteRaisedAt as Date | undefined;
    expect((await stamp('up'))?.getTime()).toBeGreaterThanOrEqual(before);
    expect((await stamp('fresh'))?.getTime()).toBeGreaterThanOrEqual(before);
    expect(await stamp('down')).toBeUndefined();
  });

  it('is idempotent: a second run finds nothing to write', async () => {
    await agents().insertMany([agent('a'), agent('b')]);
    await users().insertOne(fan(['a']));
    await backfill();

    const commands = await recordCommands(async () => {
      expect(await backfill()).toEqual({
        pending: 0,
        updated: 0,
      });
    });

    expect(commands.filter((event) => event.commandName === 'update')).toEqual([]);
  });

  it('counts without writing on a dry run', async () => {
    await agents().insertMany([agent('a'), agent('b', { favoriteCount: 5 })]);
    await users().insertOne(fan(['a']));

    const commands = await recordCommands(async () => {
      expect(await backfill({ dryRun: true })).toEqual({
        pending: 2,
        updated: 0,
      });
    });

    expect(await countOf('a')).toBeUndefined();
    expect(await countOf('b')).toBe(5);
    expect(
      commands.filter((event) => ['update', 'createIndexes'].includes(event.commandName)),
    ).toEqual([]);
  });

  it('writes in batches of the requested size', async () => {
    await agents().insertMany(['a', 'b', 'c', 'd', 'e'].map((id) => agent(id)));

    const commands = await recordCommands(() => backfill({ batchSize: 2 }));

    expect(
      commands
        .filter((event) => event.commandName === 'update')
        .map((event) => (event.command.updates as Document[]).length),
    ).toEqual([2, 2, 1]);
  });

  it('skips an agent whose count moved after it was read and settles it on the next pass', async () => {
    await agents().insertMany([agent('moved'), agent('still')]);
    await users().insertMany([fan(['moved', 'still'])]);
    const write = Collection.prototype.bulkWrite;
    const spy = jest
      .spyOn(Collection.prototype, 'bulkWrite')
      .mockImplementationOnce(async function (this: Collection, ...args: Parameters<typeof write>) {
        /** A favourites write lands between the read and the guarded write. */
        await agents().updateOne({ id: 'moved' }, { $set: { favoriteCount: 7 } });
        return write.apply(this, args);
      });

    const result = await backfill();
    spy.mockRestore();

    expect(result).toEqual({ pending: 2, updated: 2 });
    expect(await countOf('still')).toBe(1);
    expect(await countOf('moved')).toBe(1);
  });

  it('reconciles again when a favourite is saved between the totals and the write', async () => {
    await agents().insertOne(agent('busy'));
    await users().insertOne(fan(['busy']));
    const write = Collection.prototype.bulkWrite;
    const spy = jest
      .spyOn(Collection.prototype, 'bulkWrite')
      .mockImplementationOnce(async function (this: Collection, ...args: Parameters<typeof write>) {
        /** Saved after the totals were counted; the agent has no counter, so nothing moves it. */
        await users().insertOne(fan(['busy']));
        return write.apply(this, args);
      });

    const result = await backfill();
    spy.mockRestore();

    expect(await countOf('busy')).toBe(2);
    expect(result.updated).toBe(2);
  });

  it('stops after a bounded number of passes when favourites keep changing', async () => {
    await agents().insertOne(agent('churn'));
    await users().insertOne(fan(['churn']));
    const write = Collection.prototype.bulkWrite;
    const spy = jest.spyOn(Collection.prototype, 'bulkWrite').mockImplementation(async function (
      this: Collection,
      ...args: Parameters<typeof write>
    ) {
      await users().insertOne(fan(['churn']));
      return write.apply(this, args);
    });

    await backfill();
    const writes = spy.mock.calls.length;
    spy.mockRestore();

    expect(writes).toBe(5);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('run it again'));
  });

  it('repairs a negative count left by a lost update', async () => {
    await agents().insertOne(agent('short', { favoriteCount: -2 }));

    await backfill();

    expect(await countOf('short')).toBe(0);
  });

  it('builds the indexes the popular sort pages through, and nothing else', async () => {
    await agents().insertOne(agent('a'));

    await backfill();

    const keys = (await agents().indexes()).map((index) => JSON.stringify(index.key));
    expect(keys).toEqual(
      expect.arrayContaining([
        JSON.stringify({ favoriteCount: -1, _id: 1 }),
        JSON.stringify({ tenantId: 1, favoriteCount: -1, _id: 1 }),
        JSON.stringify({ favoriteRaisedAt: 1 }),
        JSON.stringify({ tenantId: 1, favoriteRaisedAt: 1 }),
      ]),
    );
    const raised = (await agents().indexes()).filter((index) => 'favoriteRaisedAt' in index.key);
    expect(raised.every((index) => index.partialFilterExpression != null)).toBe(true);
  });

  it('leaves updatedAt and every other field untouched', async () => {
    const updatedAt = new Date('2025-01-01T00:00:00Z');
    await agents().insertOne(agent('a', { updatedAt, description: 'kept' }));
    await users().insertOne(fan(['a']));

    await backfill();

    expect(await agents().findOne({ id: 'a' })).toMatchObject({
      favoriteCount: 1,
      updatedAt,
      description: 'kept',
    });
  });

  it('does nothing when there are no agents', async () => {
    await users().insertOne(fan(['a']));

    expect(await backfill()).toEqual({
      pending: 0,
      updated: 0,
    });
  });
});

describe('warnOnUnbackfilledAgentFavoriteCounts', () => {
  const WARNING = expect.stringContaining('npm run migrate:agent-favorite-counts');

  it('stays quiet when there is no agents collection yet', async () => {
    await warnOnUnbackfilledAgentFavoriteCounts(mongoose.connection);

    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('warns while an agent has no stored count', async () => {
    await agents().insertMany([agent('a', { favoriteCount: 0 }), agent('b')]);
    await backfill({ dryRun: true });
    await agents().createIndex({ favoriteCount: -1, _id: 1 });
    await agents().createIndex({ tenantId: 1, favoriteCount: -1, _id: 1 });

    await warnOnUnbackfilledAgentFavoriteCounts(mongoose.connection);

    expect(logger.warn).toHaveBeenCalledWith(WARNING);
  });

  it('warns while the count indexes are missing, even if every agent has a count', async () => {
    await agents().insertOne(agent('a', { favoriteCount: 0 }));

    await warnOnUnbackfilledAgentFavoriteCounts(mongoose.connection);

    expect(logger.warn).toHaveBeenCalledWith(WARNING);
  });

  it('warns while an agent holds a negative count', async () => {
    await agents().insertOne(agent('short', { favoriteCount: -1 }));
    await agents().createIndex({ favoriteCount: -1, _id: 1 });
    await agents().createIndex({ tenantId: 1, favoriteCount: -1, _id: 1 });

    await warnOnUnbackfilledAgentFavoriteCounts(mongoose.connection);

    expect(logger.warn).toHaveBeenCalledWith(WARNING);
  });

  it('stays quiet once the backfill has run', async () => {
    await agents().insertMany([agent('a'), agent('b')]);
    await backfill();

    await warnOnUnbackfilledAgentFavoriteCounts(mongoose.connection);

    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('logs a failed check and never throws', async () => {
    const failure = new Error('probe failed');
    const spy = jest.spyOn(mongoose.connection.db!, 'collection').mockImplementationOnce(() => {
      throw failure;
    });

    await expect(
      warnOnUnbackfilledAgentFavoriteCounts(mongoose.connection),
    ).resolves.toBeUndefined();

    expect(logger.error).toHaveBeenCalledWith(expect.any(String), failure);
    spy.mockRestore();
  });
});

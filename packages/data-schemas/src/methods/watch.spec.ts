import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { Model } from 'mongoose';
import type { WatchClaimDraft, WatchDraft, Watches } from './watch';
import type { WatchRecord } from '~/models/watch';
import { WATCH_LABEL_MAX_LENGTH, WATCH_URL_MAX_LENGTH } from '~/models/watch';
import { _resetStrictCache } from '~/models/plugins/tenantIsolation';
import { runAsSystem, tenantStorage } from '~/config/tenantContext';
import { createSubscriptions } from './subscription';
import { createModels } from '~/models';
import { createMethods } from './index';
import { createWatches } from './watch';
import logger from '~/config/winston';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

const DB_SETUP_TIMEOUT_MS = 60_000;
const TENANT_A = 'tenant-a';
const TENANT_B = 'tenant-b';
const DAY = 24 * 60 * 60 * 1000;
const owner = new mongoose.Types.ObjectId().toString();
const other = new mongoose.Types.ObjectId().toString();
const NOW = new Date('2026-11-25T12:00:00.000Z');

let server: MongoMemoryServer;
let Rows: Model<WatchRecord>;
let watches: Watches;

const as = <T>(tenantId: string, fn: () => Promise<T>): Promise<T> =>
  tenantStorage.run({ tenantId }, fn);

const stored = (): Promise<WatchRecord[]> =>
  runAsSystem(async () => Rows.find({}).lean<WatchRecord[]>());

const draft = (overrides: Partial<WatchDraft> = {}): WatchDraft => ({
  conversationId: 'convo_1',
  agentId: 'agent_1',
  subscription: 'sub_1',
  connection: 'conn_1',
  item: 'github:pr:101#7',
  label: 'acme/widgets#7',
  url: 'https://github.com/acme/widgets/pull/7',
  ...overrides,
});

const bounds = (overrides: { max?: number; ttlMs?: number; now?: Date } = {}) => ({
  max: 5,
  ttlMs: 14 * DAY,
  now: NOW,
  ...overrides,
});

const added = (overrides: Partial<WatchDraft> = {}, user = owner, tenantId = TENANT_A) =>
  as(tenantId, async () => watches.add(user, draft(overrides), bounds()));

/** Another writer's watch on its own item in `convo_1`, taking `slot` in the database. */
const rival = (n: number, slot: number) =>
  new Rows({
    id: `watch_rival_${n}`,
    user: owner,
    conversationId: 'convo_1',
    agentId: 'agent_1',
    subscription: 'sub_1',
    connection: 'conn_1',
    item: `github:pr:900#${n}`,
    slot,
    label: `acme/widgets#90${n}`,
    expiresAt: new Date(NOW.getTime() + 14 * DAY),
  }).save();

/** That writer removing its watch again, which gives its place back. */
const gone = (n: number) => Rows.deleteOne({ id: `watch_rival_${n}` });

/**
 * Runs a rival write just before each of the store's creates reaches the database, so the
 * unique place index refuses that create for real. A step gets the place the create is about
 * to take; creates past the steps run untouched.
 */
function contend(steps: Array<(slot: number) => Promise<unknown>>) {
  // `create` is overloaded, so the spy is typed by its variadic form and the call is passed on whole.
  const create = Rows.create.bind(Rows) as (...args: unknown[]) => ReturnType<typeof Rows.create>;
  const spy = jest.spyOn(Rows, 'create');
  spy.mockImplementation(async (...args: unknown[]) => {
    const [doc] = args as [Pick<WatchRecord, 'slot'>];
    await steps[spy.mock.calls.length - 1]?.(doc.slot);
    return create(...args);
  });
  return spy;
}

/** Each stored watch as its item and the place it holds. */
const places = async () =>
  (await stored())
    .map((row) => [row.item, row.slot])
    .sort(([a], [b]) => String(a).localeCompare(String(b)));

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
}, DB_SETUP_TIMEOUT_MS);

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
}, DB_SETUP_TIMEOUT_MS);

beforeEach(async () => {
  for (const name of ['AgentEventWatch', 'AgentEventSubscription']) {
    if (mongoose.models[name]) mongoose.deleteModel(name);
  }
  watches = createWatches(mongoose);
  Rows = mongoose.models.AgentEventWatch as Model<WatchRecord>;
  await runAsSystem(async () => Rows.deleteMany({}));
});

describe('add', () => {
  it("stores the owner's watch in the calling tenant, ending after its lifetime", async () => {
    const result = await added();
    expect(result).toStrictEqual({
      ok: true,
      created: true,
      value: {
        id: expect.stringMatching(/^watch_[0-9a-f-]{36}$/),
        user: owner,
        tenantId: TENANT_A,
        conversationId: 'convo_1',
        agentId: 'agent_1',
        subscription: 'sub_1',
        connection: 'conn_1',
        item: 'github:pr:101#7',
        label: 'acme/widgets#7',
        url: 'https://github.com/acme/widgets/pull/7',
        createdAt: expect.any(String),
        expiresAt: new Date(NOW.getTime() + 14 * DAY).toISOString(),
      },
    });
    expect(await stored()).toHaveLength(1);
  });

  it('renews the watch a conversation already holds on an item instead of adding another', async () => {
    const first = await added();
    const later = new Date(NOW.getTime() + DAY);
    const again = await as(TENANT_A, async () =>
      watches.add(owner, draft(), bounds({ now: later })),
    );
    expect(again).toMatchObject({ ok: true, created: false });
    if (!first.ok || !again.ok) throw new Error('expected both to succeed');
    expect(again.value.id).toBe(first.value.id);
    expect(again.value.expiresAt).toBe(new Date(later.getTime() + 14 * DAY).toISOString());
    expect(await stored()).toHaveLength(1);
  });

  it('refuses another item once the conversation holds as many as it may', async () => {
    await as(TENANT_A, async () => watches.add(owner, draft(), bounds({ max: 1 })));
    const refused = await as(TENANT_A, async () =>
      watches.add(owner, draft({ item: 'github:pr:101#8' }), bounds({ max: 1 })),
    );
    expect(refused).toStrictEqual({ ok: false, error: { code: 'limit' } });
    expect(await stored()).toHaveLength(1);
  });

  it('does not count a watch that has ended against the limit', async () => {
    await as(TENANT_A, async () => watches.add(owner, draft(), bounds({ max: 1, ttlMs: DAY })));
    const later = new Date(NOW.getTime() + 2 * DAY);
    const result = await as(TENANT_A, async () =>
      watches.add(owner, draft({ item: 'github:pr:101#8' }), bounds({ max: 1, now: later })),
    );
    expect(result).toMatchObject({ ok: true, created: true });
  });

  it('replaces an ended watch on the same item with a new one', async () => {
    const first = await as(TENANT_A, async () =>
      watches.add(owner, draft(), bounds({ ttlMs: DAY })),
    );
    const later = new Date(NOW.getTime() + 2 * DAY);
    const again = await as(TENANT_A, async () =>
      watches.add(owner, draft(), bounds({ now: later })),
    );
    if (!first.ok || !again.ok) throw new Error('expected both to succeed');
    expect(again.created).toBe(true);
    expect(again.value.id).not.toBe(first.value.id);
    expect(await stored()).toHaveLength(1);
  });

  it('keeps one watch when two calls add the same one at once', async () => {
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        as(TENANT_A, async () => watches.add(owner, draft(), bounds())),
      ),
    );
    expect(results.every((result) => result.ok)).toBe(true);
    expect(results.filter((result) => result.ok && result.created)).toHaveLength(1);
    expect(await stored()).toHaveLength(1);
  });

  it('returns and stores no tenant or page address where there is none', async () => {
    const result = await watches.add(owner, draft({ url: undefined }), bounds());
    if (!result.ok) throw new Error('expected the add to succeed');
    expect('tenantId' in result.value).toBe(false);
    expect('url' in result.value).toBe(false);
    const [row] = await stored();
    expect('tenantId' in row).toBe(false);
    expect('url' in row).toBe(false);
  });

  it('renews to the page address it is given, and keeps the stored one when given none', async () => {
    await added();
    const moved = 'https://github.com/acme/gadgets/pull/7';
    const renamed = await added({ url: moved });
    expect(renamed).toMatchObject({ ok: true, created: false, value: { url: moved } });
    expect((await stored())[0].url).toBe(moved);
    const bare = await added({ url: undefined });
    expect(bare).toMatchObject({ ok: true, created: false, value: { url: moved } });
    expect((await stored())[0].url).toBe(moved);
  });

  it('renews a watch the conversation holds even when every place is taken', async () => {
    const first = await as(TENANT_A, async () => watches.add(owner, draft(), bounds({ max: 1 })));
    const again = await as(TENANT_A, async () => watches.add(owner, draft(), bounds({ max: 1 })));
    if (!first.ok || !again.ok) throw new Error('expected both to succeed');
    expect(again.created).toBe(false);
    expect(again.value.id).toBe(first.value.id);
  });

  it("counts only the owner's watches in that conversation against its limit", async () => {
    await as(TENANT_A, async () => watches.add(other, draft(), bounds({ max: 1 })));
    await as(TENANT_A, async () =>
      watches.add(owner, draft({ conversationId: 'convo_2' }), bounds({ max: 1 })),
    );
    const result = await as(TENANT_A, async () => watches.add(owner, draft(), bounds({ max: 1 })));
    expect(result).toMatchObject({ ok: true, created: true });
    expect(await stored()).toHaveLength(3);
  });

  it('holds a lowered limit when the watches left sit on places above it', async () => {
    const made = [];
    for (let n = 0; n < 5; n++) {
      made.push(await added({ item: `github:pr:101#${n}` }));
    }
    for (const result of made.slice(0, 3)) {
      if (!result.ok) throw new Error('expected the add to succeed');
      await as(TENANT_A, async () => watches.remove(result.value.id, owner));
    }
    const refused = await as(TENANT_A, async () =>
      watches.add(owner, draft({ item: 'github:pr:101#9' }), bounds({ max: 2 })),
    );
    expect(refused).toStrictEqual({ ok: false, error: { code: 'limit' } });
    expect(await stored()).toHaveLength(2);
  });

  it('lets a write the store cannot keep fail instead of reading it as a lost race', async () => {
    await expect(added({ label: 'l'.repeat(WATCH_LABEL_MAX_LENGTH + 1) })).rejects.toThrow(/label/);
    expect(await stored()).toEqual([]);
  });

  it('reads the places again after each lost race, and takes one another writer gave back', async () => {
    const creates = contend([
      // Another writer takes place 0 first, then place 1, giving 0 back.
      (slot) => rival(1, slot),
      async (slot) => {
        await rival(2, slot);
        await gone(1);
      },
    ]);
    const result = await as(TENANT_A, async () => watches.add(owner, draft(), bounds({ max: 2 })));
    expect(result).toMatchObject({ ok: true, created: true });
    expect(creates).toHaveBeenCalledTimes(3);
    expect(await places()).toEqual([
      ['github:pr:101#7', 0],
      ['github:pr:900#2', 1],
    ]);
  });

  it('answers the limit once it has lost the race more times than there are places', async () => {
    const creates = contend([
      // Every try loses its place to another writer, who then gives the older one back.
      (slot) => rival(1, slot),
      async (slot) => {
        await rival(2, slot);
        await gone(1);
      },
      async (slot) => {
        await rival(3, slot);
        await gone(2);
      },
    ]);
    const result = await as(TENANT_A, async () => watches.add(owner, draft(), bounds({ max: 2 })));
    expect(result).toStrictEqual({ ok: false, error: { code: 'limit' } });
    // One try per place and one more; a fourth would have found place 1 free.
    expect(creates).toHaveBeenCalledTimes(3);
    expect(await places()).toEqual([['github:pr:900#3', 0]]);
  });

  it('records when it was made and nothing for later writes', async () => {
    await added();
    await added({ label: 'acme/widgets#7 renamed' });
    const [row] = await stored();
    expect(row.createdAt).toBeInstanceOf(Date);
    expect('updatedAt' in row).toBe(false);
  });

  it('builds its unique indexes where automatic indexing is off', async () => {
    const manual = new mongoose.Mongoose();
    manual.set('autoIndex', false);
    await manual.connect(server.getUri(), { dbName: 'manual-watch-indexes' });
    try {
      await as(TENANT_A, async () => createWatches(manual).add(owner, draft(), bounds()));
      const names = (await manual.models.AgentEventWatch.listIndexes()).map((index) => index.name);
      expect(names).toEqual(
        expect.arrayContaining([
          'id_1',
          'user_1_conversationId_1_item_1',
          'user_1_conversationId_1_slot_1',
        ]),
      );
    } finally {
      await manual.connection.dropDatabase();
      await manual.disconnect();
    }
  });
});

describe('binding and the limit', () => {
  it('renews under the subscription, connection and agent that allow it now', async () => {
    const first = await added();
    const again = await added({ subscription: 'sub_2', connection: 'conn_2', agentId: 'agent_2' });
    if (!first.ok || !again.ok) throw new Error('expected both to succeed');
    expect(again.created).toBe(false);
    expect(again.value).toMatchObject({
      id: first.value.id,
      subscription: 'sub_2',
      connection: 'conn_2',
      agentId: 'agent_2',
    });
    const [row] = await stored();
    expect(row).toMatchObject({ subscription: 'sub_2', connection: 'conn_2', agentId: 'agent_2' });
  });

  it('never lets concurrent adds of different items pass the limit', async () => {
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, n) =>
        as(TENANT_A, async () =>
          watches.add(owner, draft({ item: `github:pr:101#${n}` }), bounds({ max: 2 })),
        ),
      ),
    );
    expect(results.filter((result) => result.ok)).toHaveLength(2);
    expect(results.filter((result) => !result.ok)).toHaveLength(4);
    expect(await stored()).toHaveLength(2);
  });

  it('gives a removed watch its place back', async () => {
    const first = await as(TENANT_A, async () => watches.add(owner, draft(), bounds({ max: 1 })));
    if (!first.ok) throw new Error('expected the add to succeed');
    await as(TENANT_A, async () => watches.remove(first.value.id, owner));
    const next = await as(TENANT_A, async () =>
      watches.add(owner, draft({ item: 'github:pr:101#8' }), bounds({ max: 1 })),
    );
    expect(next).toMatchObject({ ok: true, created: true });
  });
});

describe('reads and removal', () => {
  it("lists only the owner's watches on that conversation that have not ended, oldest first", async () => {
    await added();
    await added({ item: 'github:pr:101#8', label: 'acme/widgets#8' });
    await added({ conversationId: 'convo_2' });
    await added({}, other);
    const listed = await as(TENANT_A, async () => watches.list(owner, 'convo_1', NOW));
    expect(listed.map((watch) => watch.label)).toEqual(['acme/widgets#7', 'acme/widgets#8']);
    const after = new Date(NOW.getTime() + 15 * DAY);
    expect(await as(TENANT_A, async () => watches.list(owner, 'convo_1', after))).toEqual([]);
  });

  it('keeps what its person chose for the item until they choose again', async () => {
    const needs = { tools: ['web_search'], why: 'To look it up' };
    const add = async (overrides: Partial<WatchDraft>) => {
      const result = await as(TENANT_A, () =>
        watches.add(owner, draft({ madeBy: 'agent', ...overrides }), bounds()),
      );
      if (!result.ok) throw new Error('expected the add to succeed');
      return result.value;
    };
    expect(await add({ tools: false, bots: true, needs })).toMatchObject({
      tools: false,
      bots: true,
      needs,
    });
    expect(await add({})).toMatchObject({ tools: false, bots: true, needs });
    const again = await add({ tools: true, bots: false, needs: null });
    for (const field of ['tools', 'bots', 'needs']) expect(again).not.toHaveProperty(field);
    const { id } = await add({ tools: false });
    expect(await as(TENANT_A, () => watches.allow(id, other, NOW))).toBeNull();
    expect(await as(TENANT_A, () => watches.allow(id, owner, NOW))).not.toHaveProperty('tools');
  });

  it("gets, removes and drops only the owner's watch", async () => {
    const result = await added();
    if (!result.ok) throw new Error('expected the add to succeed');
    const { id } = result.value;
    expect(await as(TENANT_A, async () => watches.get(id, other, NOW))).toBeNull();
    expect(await as(TENANT_A, async () => watches.remove(id, other))).toBe(false);
    expect(await as(TENANT_A, async () => watches.get(id, owner, NOW))).not.toBeNull();
    expect(await as(TENANT_A, async () => watches.remove(id, owner))).toBe(true);
    expect(await stored()).toEqual([]);
    await added();
    expect(await as(TENANT_A, async () => watches.drop(other, 'convo_1', 'github:pr:101#7'))).toBe(
      false,
    );
    expect(await as(TENANT_A, async () => watches.drop(owner, 'convo_1', 'github:pr:101#7'))).toBe(
      true,
    );
  });

  it('lists by when each watch was made, not by where it is stored', async () => {
    const first = await added();
    await added({ item: 'github:pr:101#8', label: 'acme/widgets#8' });
    if (!first.ok) throw new Error('expected the add to succeed');
    // Stored first but made last: written past the model, which keeps `createdAt` fixed.
    await Rows.collection.updateOne(
      { id: first.value.id },
      { $set: { createdAt: new Date(Date.now() + DAY) } },
    );
    const listed = await as(TENANT_A, async () => watches.list(owner, 'convo_1', NOW));
    expect(listed.map((watch) => watch.label)).toEqual(['acme/widgets#8', 'acme/widgets#7']);
  });

  it("never reads another tenant's watch", async () => {
    const result = await added({}, owner, TENANT_B);
    if (!result.ok) throw new Error('expected the add to succeed');
    expect(await as(TENANT_A, async () => watches.get(result.value.id, owner, NOW))).toBeNull();
    expect(await as(TENANT_A, async () => watches.list(owner, 'convo_1', NOW))).toEqual([]);
  });
});

describe('count', () => {
  const CONN = { id: 'conn_1', tenantId: TENANT_A };

  it("counts every owner's watches on the connection that have not ended", async () => {
    await added();
    await added({ conversationId: 'convo_2' }, other);
    await added({ connection: 'conn_2', conversationId: 'convo_3' });

    expect(await watches.count(CONN, NOW)).toBe(2);
    expect(await watches.count({ id: 'conn_2', tenantId: TENANT_A }, NOW)).toBe(1);
    expect(await watches.count(CONN, new Date(NOW.getTime() + 15 * DAY))).toBe(0);
  });

  it("reads the connection's tenant, whatever scope the caller is in", async () => {
    await added();
    // A user belongs to one tenant: another tenant's watch is another user's.
    await added({ conversationId: 'convo_4' }, new mongoose.Types.ObjectId().toString(), TENANT_B);

    expect(await watches.count(CONN, NOW)).toBe(1);
    expect(await as(TENANT_B, async () => watches.count(CONN, NOW))).toBe(1);
    expect(await watches.count({ id: 'conn_1' }, NOW)).toBe(0);
  });
});

describe('following', () => {
  it("finds the connection's watches on the items, in the connection's tenant only", async () => {
    await added();
    await added({ conversationId: 'convo_2' }, other);
    await added({ connection: 'conn_2', conversationId: 'convo_3' });
    // A user belongs to one tenant: another tenant's watch is another user's.
    await added({ conversationId: 'convo_4' }, new mongoose.Types.ObjectId().toString(), TENANT_B);
    const found = await watches.following(
      { id: 'conn_1', tenantId: TENANT_A },
      ['github:pr:101#7'],
      NOW,
    );
    expect(found.map((watch) => [watch.user, watch.conversationId]).sort()).toEqual(
      [
        [owner, 'convo_1'],
        [other, 'convo_2'],
      ].sort(),
    );
  });

  it('skips a watch that has ended and reads nothing for no items', async () => {
    await added();
    const after = new Date(NOW.getTime() + 15 * DAY);
    expect(
      await watches.following({ id: 'conn_1', tenantId: TENANT_A }, ['github:pr:101#7'], after),
    ).toEqual([]);
    expect(await watches.following({ id: 'conn_1', tenantId: TENANT_A }, [], NOW)).toEqual([]);
  });

  it('reads a tenantless connection as rows with no tenant, not every tenant', async () => {
    await added();
    expect(await watches.following({ id: 'conn_1' }, ['github:pr:101#7'], NOW)).toEqual([]);
  });
});

describe('cleanup with its subscription and conversation', () => {
  it("removes a subscription's watches with it, and an owner's with a purge", async () => {
    const subscriptions = createSubscriptions(mongoose);
    const subscription = await as(TENANT_A, async () =>
      subscriptions.create(owner, {
        connection: 'conn_1',
        agentId: 'agent_1',
        events: ['github.pull_request_review.submitted'],
        target: 'new',
        prompt: 'Read it.',
        actors: 'write',
        bots: false,
        enabled: true,
        watch: true,
      }),
    );
    await added({ subscription: subscription.id });
    await added({ subscription: 'sub_other', conversationId: 'convo_2' });
    await added({ subscription: subscription.id }, other);
    expect(await as(TENANT_A, async () => subscriptions.remove(subscription.id, owner))).toBe(true);
    expect((await stored()).map((row) => [String(row.user), row.subscription]).sort()).toEqual(
      [
        [owner, 'sub_other'],
        [other, subscription.id],
      ].sort(),
    );
    await as(TENANT_A, async () => subscriptions.purge(owner));
    expect((await stored()).map((row) => String(row.user))).toEqual([other]);
  });

  it("ends a conversation's watches when the conversation is deleted, and no other's", async () => {
    const models = createModels(mongoose);
    const methods = createMethods(mongoose);
    await runAsSystem(async () =>
      models.Conversation.create([
        { conversationId: 'convo_1', user: owner, endpoint: 'agents' },
        { conversationId: 'convo_2', user: owner, endpoint: 'agents' },
      ]),
    );
    await added({}, owner, TENANT_A);
    await added({ conversationId: 'convo_2' }, owner, TENANT_A);
    await runAsSystem(async () => methods.deleteConvos(owner, { conversationId: 'convo_1' }));
    expect((await stored()).map((row) => row.conversationId)).toEqual(['convo_2']);
  });

  it('deletes a conversation where no watch is kept, and logs no failure', async () => {
    const models = createModels(mongoose);
    const methods = createMethods(mongoose);
    mongoose.deleteModel('AgentEventWatch');
    await runAsSystem(async () =>
      models.Conversation.create({ conversationId: 'convo_1', user: owner, endpoint: 'agents' }),
    );
    const result = await runAsSystem(async () =>
      methods.deleteConvos(owner, { conversationId: 'convo_1' }),
    );
    expect(result.deletedCount).toBe(1);
    expect(logger.error).not.toHaveBeenCalledWith(
      '[deleteConvos] Watch removal deferred to expiry',
      expect.anything(),
    );
  });

  it('declares the indexes routing, listing, uniqueness and expiry need', async () => {
    await Rows.syncIndexes();
    const indexes = await Rows.collection.indexes();
    const byName = Object.fromEntries(indexes.map((index) => [index.name, index]));
    expect(byName['id_1']).toMatchObject({ key: { id: 1 }, unique: true });
    expect(byName['connection_1_item_1']?.key).toEqual({ connection: 1, item: 1 });
    expect(byName['user_1_conversationId_1_item_1']).toMatchObject({
      key: { user: 1, conversationId: 1, item: 1 },
      unique: true,
    });
    expect(byName['user_1_conversationId_1_slot_1']).toMatchObject({ unique: true });
    expect(byName['expiresAt_1']).toMatchObject({ expireAfterSeconds: 0 });
    expect(Rows.collection.collectionName).toBe('agenteventwatches');
  });
});

describe('the collection', () => {
  const row = {
    id: 'watch_1',
    user: owner,
    ...draft(),
    slot: 0,
    expiresAt: NOW,
  };

  it('accepts a whole row', async () => {
    await expect(new Rows(row).validate()).resolves.toBeUndefined();
  });

  // The store always supplies these, so only a write that goes around it can leave one out.
  it.each([
    'id',
    'user',
    'conversationId',
    'agentId',
    'subscription',
    'connection',
    'item',
    'slot',
    'label',
    'expiresAt',
  ] as const)('refuses a row with no %s', async (field) => {
    await expect(new Rows({ ...row, [field]: undefined }).validate()).rejects.toThrow(
      new RegExp(`\\b${field}\\b`),
    );
  });

  it('refuses a page address past its bound', async () => {
    const url = `https://github.com/${'a'.repeat(WATCH_URL_MAX_LENGTH)}`;
    await expect(new Rows({ ...row, url }).validate()).rejects.toThrow(/\burl\b/);
  });
});

describe('claim', () => {
  let conversations = 0;
  const claimDraft = (overrides: Partial<WatchClaimDraft> = {}): WatchClaimDraft => ({
    ...draft({ conversationId: `convo_claim_${(conversations += 1)}` }),
    user: owner,
    tenantId: TENANT_A,
    origin: 'github_origin_1',
    ...overrides,
  });

  it('claims a key for the subscription in its own tenant, whatever scope the caller is in', async () => {
    const claimed = await watches.claim(claimDraft(), 14 * DAY, NOW);
    expect(claimed.won).toBe(true);
    expect(claimed.value).toMatchObject({
      user: owner,
      tenantId: TENANT_A,
      subscription: 'sub_1',
      item: 'github:pr:101#7',
      origin: 'github_origin_1',
      expiresAt: new Date(NOW.getTime() + 14 * DAY).toISOString(),
    });
    // The conversation it starts reads it as one of its own watches.
    const listed = await as(TENANT_A, () => watches.list(owner, claimed.value.conversationId, NOW));
    expect(listed.map((watch) => watch.id)).toEqual([claimed.value.id]);
  });

  it('holds a claim pending until its start is published, from any scope', async () => {
    const claimed = await watches.claim(claimDraft(), 14 * DAY, NOW);
    expect(claimed.value.pending).toBe(true);
    await watches.publish(claimed.value.id);
    const read = await as(TENANT_A, () => watches.get(claimed.value.id, owner, NOW));
    expect(read).not.toHaveProperty('pending');
    // Publishing again, or a watch a chat made, changes nothing.
    await watches.publish(claimed.value.id);
    const plain = await added();
    if (!plain.ok) throw new Error('expected the watch to be added');
    expect(plain.value).not.toHaveProperty('pending');
  });

  it('claims, publishes and releases outside any tenant scope with tenant isolation strict', async () => {
    const strict = process.env.TENANT_ISOLATION_STRICT;
    process.env.TENANT_ISOLATION_STRICT = 'true';
    _resetStrictCache();
    try {
      const published = await watches.claim(claimDraft(), 14 * DAY, NOW);
      await watches.publish(published.value.id);
      const given = await watches.claim(claimDraft({ item: 'github:pr:101#8' }), 14 * DAY, NOW);
      await watches.release(given.value.id);
      // A tenantless subscription's claim, read back when a second event loses it.
      const tenantless = { item: 'github:pr:101#9', tenantId: undefined };
      const first = await watches.claim(claimDraft(tenantless), 14 * DAY, NOW);
      const second = await watches.claim(
        claimDraft({ ...tenantless, origin: 'o2' }),
        14 * DAY,
        NOW,
      );
      expect([first.won, second.won, second.value.id]).toEqual([true, false, first.value.id]);
      await watches.release(first.value.id);
    } finally {
      if (strict == null) delete process.env.TENANT_ISOLATION_STRICT;
      else process.env.TENANT_ISOLATION_STRICT = strict;
      _resetStrictCache();
    }
    const rows = await stored();
    expect(rows.map((row) => [row.item, row.pending])).toEqual([['github:pr:101#7', undefined]]);
  });

  it('releases only a claim whose start was never published', async () => {
    const published = await watches.claim(claimDraft(), 14 * DAY, NOW);
    await watches.publish(published.value.id);
    await watches.release(published.value.id);
    expect(await stored()).toHaveLength(1);
  });

  it("renews a group's claim in place under its own subscription", async () => {
    const mine = await watches.claim(claimDraft(), DAY, NOW);
    const renewed = await as(TENANT_A, () =>
      watches.add(owner, draft({ conversationId: mine.value.conversationId }), bounds()),
    );
    if (!renewed.ok) throw new Error('expected the watch to be renewed');
    expect(renewed).toMatchObject({ created: false });
    expect(renewed.value).toMatchObject({
      id: mine.value.id,
      subscription: 'sub_1',
      origin: 'github_origin_1',
      expiresAt: new Date(NOW.getTime() + 14 * DAY).toISOString(),
    });
  });

  it('makes a claim renewed under another subscription that one’s watch, without a collision', async () => {
    const mine = await watches.claim(claimDraft(), DAY, NOW);
    // The other subscription holds its own claim on the same pull request, elsewhere.
    await watches.claim(claimDraft({ subscription: 'sub_2' }), DAY, NOW);
    const renewed = await as(TENANT_A, () =>
      watches.add(
        owner,
        draft({ conversationId: mine.value.conversationId, subscription: 'sub_2' }),
        bounds(),
      ),
    );
    if (!renewed.ok) throw new Error('expected the watch to be renewed');
    expect(renewed).toMatchObject({ created: false });
    expect(renewed.value).toMatchObject({ id: mine.value.id, subscription: 'sub_2' });
    expect(renewed.value).not.toHaveProperty('origin');
    expect(renewed.value).not.toHaveProperty('pending');
    // sub_1 has given the item up, so its next event claims afresh.
    const again = await watches.claim(claimDraft({ origin: 'github_origin_9' }), DAY, NOW);
    expect(again.won).toBe(true);
  });

  it('gives the claim already held to a second event, which starts nothing of its own', async () => {
    const first = await watches.claim(claimDraft(), 14 * DAY, NOW);
    const second = await watches.claim(claimDraft({ origin: 'github_origin_2' }), 14 * DAY, NOW);
    expect(second).toEqual({ won: false, value: first.value });
    expect(await stored()).toHaveLength(1);
  });

  it('lets exactly one of many events arriving together claim a new key', async () => {
    const claims = await Promise.all(
      Array.from({ length: 12 }, (_, n) =>
        watches.claim(claimDraft({ origin: `github_origin_${n}` }), 14 * DAY, NOW),
      ),
    );
    expect(claims.filter((claim) => claim.won)).toHaveLength(1);
    expect(new Set(claims.map((claim) => claim.value.conversationId)).size).toBe(1);
    expect(await stored()).toHaveLength(1);
  });

  it('replaces a claim that has ended but that the server has not removed yet', async () => {
    const old = await watches.claim(claimDraft(), DAY, NOW);
    const later = new Date(NOW.getTime() + 2 * DAY);
    const fresh = await watches.claim(claimDraft({ origin: 'github_origin_2' }), DAY, later);
    expect(fresh.won).toBe(true);
    expect(fresh.value.id).not.toBe(old.value.id);
    expect((await stored()).map((row) => row.id)).toEqual([fresh.value.id]);
  });

  it('holds keys apart: other subscriptions, other keys, and watches a chat made', async () => {
    // A chat following the same pull request is not a claim, and does not stand in for one.
    await added();
    const mine = await watches.claim(claimDraft(), 14 * DAY, NOW);
    const theirs = await watches.claim(claimDraft({ subscription: 'sub_2' }), 14 * DAY, NOW);
    const repo = await watches.claim(claimDraft({ item: 'github:repo:101' }), 14 * DAY, NOW);
    expect([mine.won, theirs.won, repo.won]).toEqual([true, true, true]);
    expect(await stored()).toHaveLength(4);
  });

  it('stores no tenant for a subscription with none', async () => {
    const claimed = await watches.claim(claimDraft({ tenantId: undefined }), 14 * DAY, NOW);
    expect(claimed.value.tenantId).toBeUndefined();
    const [row] = await stored();
    expect(row.tenantId).toBeUndefined();
  });

  it('lets a write the store cannot keep fail instead of reading it as a lost claim', async () => {
    await expect(
      watches.claim(claimDraft({ label: 'x'.repeat(WATCH_LABEL_MAX_LENGTH + 1) }), DAY, NOW),
    ).rejects.toThrow(/label/);
  });
});

describe('watches of the subscribe tool', () => {
  const mine = {
    madeBy: 'agent',
    instructions: 'Fix what the review asks for.',
    events: ['github.pull_request_review.submitted'],
  } as const;
  const follow = (overrides: Partial<WatchDraft> = {}) =>
    added({ ...mine, events: [...mine.events], ...overrides });
  const only = async () => (await stored())[0];

  it('keeps what reaches the chat, and replaces it when asked again', async () => {
    const first = await follow();
    expect(first).toMatchObject({ ok: true, created: true, value: mine });
    const again = await follow({ instructions: undefined, events: undefined });
    expect(again).toMatchObject({ ok: true, created: false, value: { madeBy: 'agent' } });
    const row = await only();
    expect(row.instructions).toBeUndefined();
    expect(row.events).toBeUndefined();
  });

  it('stays the tool’s own when it is renewed any other way', async () => {
    await follow();
    await added({ subscription: 'sub_2' });
    expect(await only()).toMatchObject({ ...mine, subscription: 'sub_2' });
  });

  it('takes the place of a claim under the same subscription', async () => {
    await as(TENANT_A, () =>
      watches.claim({ ...draft(), user: owner, tenantId: TENANT_A, origin: 'evt_1' }, DAY, NOW),
    );
    await follow();
    const row = await only();
    expect(row).toMatchObject(mine);
    expect(row.origin).toBeUndefined();
    expect(row.pending).toBeUndefined();
  });

  it('keeps why an event was held back until it is cleared or asked for again', async () => {
    const result = await follow();
    if (!result.ok) throw new Error('Not followed');
    const { id } = result.value;
    const held = (reason: Parameters<Watches['hold']>[2], user = owner) =>
      as(TENANT_A, () => watches.hold(id, user, reason));
    await held('access_lost', other);
    expect((await only()).held).toBeUndefined();
    await held('access_lost');
    expect((await only()).held).toBe('access_lost');
    await held(null);
    expect((await only()).held).toBeUndefined();
    await held('account_unlinked');
    await follow();
    expect((await only()).held).toBeUndefined();
  });

  it('ends with the subscription it runs under, in every chat', async () => {
    await follow();
    await follow({ conversationId: 'convo_2' });
    await follow({ conversationId: 'convo_3', subscription: 'sub_2' });
    await added({ conversationId: 'convo_4' });
    await as(TENANT_A, () => watches.end('sub_1', other));
    expect(await stored()).toHaveLength(4);
    await as(TENANT_A, () => watches.end('sub_1', owner));
    expect((await stored()).map((row) => row.conversationId).sort()).toEqual([
      'convo_3',
      'convo_4',
    ]);
  });

  it('lists an owner’s under one subscription, in every chat, and no other', async () => {
    await follow();
    await follow({ conversationId: 'convo_2' });
    await follow({ conversationId: 'convo_3', subscription: 'sub_2' });
    await as(TENANT_A, () =>
      watches.add(other, { ...draft({ conversationId: 'convo_4' }), madeBy: 'agent' }, bounds()),
    );
    const under = (limit: number, now = NOW) =>
      as(TENANT_A, () => watches.under('sub_1', owner, limit, now));
    expect((await under(10)).map((watch) => watch.conversationId).sort()).toEqual([
      'convo_1',
      'convo_2',
    ]);
    expect(await under(1)).toHaveLength(1);
    expect(await under(10, new Date(+NOW + 15 * DAY))).toEqual([]);
  });
});

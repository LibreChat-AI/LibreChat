import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import { MongoMemoryServer } from 'mongodb-memory-server';
import {
  bindGenerationWrites,
  withGenerationWrites,
  createGenerationFenceStorage,
  GENERATION_PLACEHOLDER_TTL_MS,
} from './generationFence';
import { createFixedScheduleHold, FixedScheduleConflict } from './fixedSchedule';
import { createMethods } from './index';
import { createModels } from '~/models';

const instance = new mongoose.Mongoose();
let server: MongoMemoryServer;
const fence = createGenerationFenceStorage(instance);
const store = createMethods(instance, {
  claimFixedScheduleWrite: createFixedScheduleHold(instance).claim,
});
const scope = { user: 'owner', conversationId: 'conversation', tenantId: 'tenant' };
const messages = () => instance.connection.collection('messages');
const conversations = () => instance.connection.collection('conversations');
const lanes = () =>
  instance.connection.collection<{ _id: string; epoch: number; ready: boolean; expiredAt?: Date }>(
    'generationWriteFences',
  );
const id = (target: { id: string } | null) => new mongoose.Types.ObjectId(target!.id);

const DRIVER_METHODS = [
  'find',
  'findOne',
  'findOneAndUpdate',
  'findOneAndDelete',
  'updateOne',
  'updateMany',
  'replaceOne',
  'bulkWrite',
  'insertOne',
  'insertMany',
  'deleteOne',
  'deleteMany',
  'countDocuments',
  'aggregate',
  'distinct',
] as const;

/** Counts driver calls (one round trip each) per collection while `run` executes. The
 * driver's `findOne` calls `find` synchronously; only the outer call is a round trip. */
async function countCalls(run: () => Promise<void>): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  const prototype = instance.mongo.Collection.prototype;
  let nested = false;
  const spies = DRIVER_METHODS.map((method) => {
    const original = prototype[method];
    return jest.spyOn(prototype, method).mockImplementation(function (
      this: InstanceType<typeof instance.mongo.Collection>,
      ...args: never[]
    ) {
      if (nested) return (original as (...input: never[]) => unknown).apply(this, args);
      const label = this.collectionName;
      counts[label] = (counts[label] ?? 0) + 1;
      nested = true;
      try {
        return (original as (...input: never[]) => unknown).apply(this, args);
      } finally {
        nested = false;
      }
    } as never);
  });
  try {
    await run();
  } finally {
    spies.forEach((spy) => spy.mockRestore());
  }
  return counts;
}

beforeAll(async () => {
  server = await MongoMemoryServer.create({
    instance: { args: process.platform === 'win32' ? [] : ['--nounixsocket'] },
  });
  createModels(instance);
  await instance.connect(server.getUri(), { autoIndex: false, autoCreate: false });
  await instance.models.Message.createIndexes();
  await instance.models.Conversation.createIndexes();
});

afterAll(async () => {
  await instance.disconnect();
  await server?.stop();
});

afterEach(async () => {
  await lanes().deleteMany({});
  await messages().deleteMany({});
  await conversations().deleteMany({});
});

test('revokes both an existing message and an unwritten target before opening admission', async () => {
  expect(await fence.advance(scope, 1)).toBe(true);
  const existing = id(await fence.reserveMessage(scope, 1, 'existing'));
  const unwritten = id(await fence.reserveMessage(scope, 1, 'unwritten'));
  await messages().updateOne({ _id: existing }, { $set: { text: 'partial' } });

  expect(await fence.advance(scope, 2)).toBe(true);
  expect(await fence.reserveMessage(scope, 2, 'successor')).not.toBeNull();
  expect(await fence.advance(scope, 1)).toBe(false);
  expect(await fence.reserveMessage(scope, 1, 'successor')).toBeNull();
  for (const target of [existing, unwritten]) {
    const written = await messages().updateOne(
      { _id: target, generationWriteEpoch: 1 },
      { $set: { text: 'late' } },
    );
    expect(written.matchedCount).toBe(0);
  }
  expect(await messages().findOne({ _id: existing })).toMatchObject({ text: 'partial' });
  expect(await messages().findOne({ _id: unwritten })).not.toHaveProperty('text');
});

test('retries a partial revocation without granting either writer admission during it', async () => {
  expect(await fence.advance(scope, 1)).toBe(true);
  const target = id(await fence.reserveMessage(scope, 1, 'target'));

  // The first takeover committed the lane CAS but exited before touching its targets.
  await lanes().updateOne(
    { _id: JSON.stringify(['tenant', 'owner', 'conversation']) },
    { $set: { epoch: 2, ready: false } },
  );
  expect(await fence.reserveMessage(scope, 1, 'next')).toBeNull();
  expect(await fence.reserveMessage(scope, 2, 'next')).toBeNull();
  expect(await fence.advance(scope, 2)).toBe(true);
  expect(await fence.reserveMessage(scope, 2, 'next')).not.toBeNull();
  expect(await messages().findOne({ _id: target })).toMatchObject({ generationWriteEpoch: 2 });
});

test('placeholders and tombstones expire, while the lane and stored rows do not', async () => {
  const before = Date.now();
  expect(await fence.advance(scope, 1)).toBe(true);
  const abandoned = id(await fence.reserveMessage(scope, 1, 'abandoned'));
  const placeholder = await messages().findOne({ _id: abandoned });
  expect(placeholder?.messageId).toBe(`generation-reservation:${abandoned.toHexString()}`);
  expect(placeholder?.expiredAt.getTime()).toBeGreaterThanOrEqual(
    before + GENERATION_PLACEHOLDER_TTL_MS,
  );
  await messages().deleteOne({ _id: abandoned });
  // The successor's tombstone for the missing row expires the same way.
  expect(await fence.advance(scope, 2)).toBe(true);
  expect((await messages().findOne({ _id: abandoned }))?.expiredAt).toBeInstanceOf(Date);
  expect((await lanes().findOne({}))?.expiredAt).toBeInstanceOf(Date);
  // The index build runs beside the generation start rather than in front of it.
  const deadline = Date.now() + 5000;
  const expiring = async () =>
    (await lanes().indexes()).some(
      (index) => index.key.expiredAt === 1 && index.expireAfterSeconds === 0,
    );
  while (!(await expiring()) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  expect(await expiring()).toBe(true);
});

describe('a fenced chat turn', () => {
  const user = 'turn-owner';
  const ctx = { userId: user };

  /** The writes of an ordinary agents turn after the generation is bound, in order. */
  async function turn(conversationId: string, userMessageId: string, responseId: string) {
    const userMessage = {
      conversationId,
      messageId: userMessageId,
      parentMessageId: '00000000-0000-0000-0000-000000000000',
      text: 'question',
      isCreatedByUser: true,
    };
    const response = {
      conversationId,
      messageId: responseId,
      parentMessageId: userMessageId,
      text: 'answer',
      isCreatedByUser: false,
    };
    const asked = await store.saveMessage(ctx, userMessage);
    expect(asked).toMatchObject({ text: 'question' });
    expect(
      await store.saveConvo(
        ctx,
        { conversationId, endpoint: 'agents' },
        { appendMessageIds: [String(asked?._id)] },
      ),
    ).toMatchObject({ conversationId });
    await store.updateMessage(user, { messageId: userMessageId, tokenCount: 3 });
    const answered = await store.saveMessage(ctx, response);
    expect(answered).toMatchObject({ text: 'answer' });
    expect(
      await store.saveConvo(ctx, { conversationId }, { appendMessageIds: [String(answered?._id)] }),
    ).toMatchObject({ conversationId });
    expect(await store.saveMessage(ctx, userMessage)).toMatchObject({ text: 'question' });
    expect(await store.saveMessage(ctx, { ...response, text: 'final' })).toMatchObject({
      text: 'final',
    });
  }

  test('reuses its reservations instead of re-reading the lane for every save', async () => {
    const conversationId = randomUUID();
    const lane = { user, conversationId };
    await withGenerationWrites(async () => {
      expect(await fence.advance(lane, 1)).toBe(true);
      bindGenerationWrites(lane, 1);
      await turn(conversationId, randomUUID(), randomUUID());
    });

    let started = false;
    const calls = await countCalls(() =>
      withGenerationWrites(async () => {
        started = await fence.advance(lane, 2);
        bindGenerationWrites(lane, 2);
        await turn(conversationId, randomUUID(), randomUUID());
      }),
    );
    expect(started).toBe(true);
    /* Lane: advance CAS and ready CAS, then one enrollment per new message. The
     * conversation stays bound across turns, and repeated saves reuse reservations. */
    expect(calls.generationWriteFences).toBe(4);
    const unfenced = await countCalls(() => turn(conversationId, randomUUID(), randomUUID()));
    expect(unfenced.generationWriteFences).toBeUndefined();
    /* Rows: the revocation batch, the carried conversation stamp, and one identity lookup
     * plus one placeholder stamp per new message. The bound turn checks its fixed-schedule
     * hold once instead of at each of its six claimed writes. Before reservations were
     * reused, this turn took 50 calls against 17 unfenced. */
    const total = (counts: Record<string, number>) =>
      Object.values(counts).reduce((sum, count) => sum + count, 0);
    expect(total(unfenced)).toBe(17);
    expect(total(calls)).toBe(22);
    const stored = await conversations().findOne({ conversationId });
    expect(stored?.messages).toHaveLength(6);
    expect(stored?.expiredAt ?? null).toBeNull();
    expect(await messages().countDocuments({ conversationId, expiredAt: { $ne: null } })).toBe(0);
  });

  test('stores new rows with the same fields as a save without a fence', async () => {
    const save = async (conversationId: string) => {
      const ctx = { userId: scope.user };
      await store.saveMessage(ctx, {
        messageId: `${conversationId}-user`,
        conversationId,
        text: 'question',
        isCreatedByUser: true,
      });
      await store.saveConvo(ctx, { conversationId, endpoint: 'agents', tags: ['kept'] });
    };
    const rows = async (conversationId: string) => ({
      conversation: await conversations().findOne({ conversationId }),
      message: await messages().findOne({ conversationId }),
    });
    /** Leaves out the values of one row and the bookkeeping: the fence's own field, Mongoose's
     * version counter, and the search flag, which message saves leave to the search plugin. */
    const fields = (row: Record<string, unknown> | null) => {
      const own = ['_id', 'messageId', 'conversationId', 'createdAt', 'updatedAt', 'messages'];
      const {
        generationWriteEpoch: _epoch,
        __v: _version,
        _meiliIndex: _indexed,
        expiredAt,
        ...rest
      } = row ?? {};
      expect(expiredAt ?? null).toBeNull();
      return Object.fromEntries(
        Object.entries(rest).map(([key, value]) => [key, own.includes(key) ? 'own' : value]),
      );
    };

    const unfenced = randomUUID();
    const fenced = { user: scope.user, conversationId: randomUUID() };
    await save(unfenced);
    await withGenerationWrites(async () => {
      bindGenerationWrites(fenced, 1);
      expect(await fence.advance(fenced, 1)).toBe(true);
      await save(fenced.conversationId);
    });

    const [plain, stored] = [await rows(unfenced), await rows(fenced.conversationId)];
    expect(stored.conversation).toMatchObject({
      title: 'New Chat',
      isArchived: false,
      chatProjectId: null,
      tags: ['kept'],
      files: [],
    });
    expect(stored.message).toMatchObject({ model: null, error: false, isCreatedByUser: true });
    expect(fields(stored.conversation)).toEqual(fields(plain.conversation));
    expect(fields(stored.message)).toEqual(fields(plain.message));
  });

  test('a revoked predecessor writes nothing through the reservations it already holds', async () => {
    const conversationId = randomUUID();
    const lane = { user, conversationId };
    const messageId = randomUUID();
    const message = { conversationId, messageId, text: 'first', isCreatedByUser: false };
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let ready!: () => void;
    const saved = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const predecessor = withGenerationWrites(async () => {
      expect(await fence.advance(lane, 1)).toBe(true);
      bindGenerationWrites(lane, 1);
      expect(await store.saveMessage(ctx, message)).toMatchObject({ text: 'first' });
      expect(await store.saveConvo(ctx, { conversationId, title: 'first' })).not.toBeNull();
      ready();
      await held;
      const late = await countCalls(async () => {
        expect(await store.saveMessage(ctx, { ...message, text: 'late' })).toBeNull();
        expect(await store.saveConvo(ctx, { conversationId, title: 'late' })).toBeNull();
      });
      // The cached reservations skip the lane; the epoch in the write filter rejects them.
      expect(late.generationWriteFences).toBeUndefined();
    });
    await saved;
    await withGenerationWrites(async () => {
      expect(await fence.advance(lane, 2)).toBe(true);
    });
    release();
    await predecessor;
    expect(await instance.models.Message.findOne({ messageId }).lean()).toMatchObject({
      text: 'first',
    });
    expect(await instance.models.Conversation.findOne({ conversationId }).lean()).toMatchObject({
      title: 'first',
    });
  });

  test('checks the fixed-schedule hold once per generation and still refuses a held chat', async () => {
    const conversationId = randomUUID();
    const lane = { user, conversationId };
    await withGenerationWrites(async () => {
      expect(await fence.advance(lane, 1)).toBe(true);
      bindGenerationWrites(lane, 1);
      await turn(conversationId, randomUUID(), randomUUID());
    });
    const reads = jest.spyOn(instance.models.Conversation, 'exists');
    await withGenerationWrites(async () => {
      expect(await fence.advance(lane, 2)).toBe(true);
      bindGenerationWrites(lane, 2);
      await turn(conversationId, randomUUID(), randomUUID());
    });
    expect(reads).toHaveBeenCalledTimes(1);
    reads.mockRestore();

    await conversations().updateOne({ conversationId }, { $set: { fixedScheduleHold: 'token' } });
    await withGenerationWrites(async () => {
      expect(await fence.advance(lane, 3)).toBe(true);
      bindGenerationWrites(lane, 3);
      await expect(
        store.saveMessage(ctx, { conversationId, messageId: randomUUID(), text: 'held' }),
      ).rejects.toBeInstanceOf(FixedScheduleConflict);
    });
  });

  test('conversation deletion and account erasure remove the lanes', async () => {
    const [kept, deleted] = [randomUUID(), randomUUID()];
    for (const conversationId of [kept, deleted]) {
      await withGenerationWrites(async () => {
        expect(await fence.advance({ user, conversationId }, 1)).toBe(true);
        bindGenerationWrites({ user, conversationId }, 1);
        await turn(conversationId, randomUUID(), randomUUID());
      });
    }
    const other = { user: 'someone-else', conversationId: randomUUID() };
    expect(await fence.advance(other, 1)).toBe(true);
    expect(await lanes().countDocuments()).toBe(3);

    await store.deleteConvos(user, { conversationId: deleted });
    expect(await lanes().countDocuments({ conversationId: deleted })).toBe(0);
    expect(await lanes().countDocuments({ conversationId: kept })).toBe(1);

    await store.deleteMessages({ user });
    expect(await lanes().countDocuments({ user })).toBe(0);
    expect(await lanes().countDocuments({ user: other.user })).toBe(1);
  });
});

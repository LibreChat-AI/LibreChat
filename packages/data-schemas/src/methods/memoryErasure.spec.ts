import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { CheckpointMemory } from '~/checkpoints/types';
import type { IContextEntry } from '~/types';
import type { AllMethods } from './index';
import { createMongoCheckpointRepository } from '~/checkpoints/mongo';
import { createCheckpointNamespace } from '~/checkpoints/identity';
import { describeLines } from '~/checkpoints/memory';
import { createModels } from '~/models';
import { createMethods } from './index';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

const TEXT = 'lives in Lisbon';
const MINUTE = 60_000;
const ago = (ms: number) => new Date(Date.now() - ms);
const GONE = ['gone'];
const entry = (sources?: string[]): IContextEntry => ({ key: 'memory', value: TEXT, sources });
const other: IContextEntry = { key: 'artifacts', value: 'kept' };

let server: MongoMemoryServer;
let methods: AllMethods;
let user: string;
const cleanPausedMemory = jest.fn(async () => undefined);

const rows = (name: string) => mongoose.connection.collection(name);
const pending = async () =>
  (await mongoose.models.MemoryErasure.findById(user).lean<{ since?: Date }>())?.since != null;
/** Every document of every collection, so that no copy is missed. */
async function stored(text = TEXT): Promise<string[]> {
  const found: string[] = [];
  for (const { name } of await mongoose.connection.db!.listCollections().toArray()) {
    for await (const row of rows(name).find({})) {
      const bytes = Object.values(row).map((value) =>
        value instanceof mongoose.mongo.Binary ? Buffer.from(value.value()).toString('utf8') : '',
      );
      if (`${JSON.stringify(row)}${bytes.join('')}`.includes(text)) found.push(name);
    }
  }
  return found.sort();
}
/** Waits for the cleaning that a change begins. Its last step is the paused runs. */
async function settled(times = 1): Promise<void> {
  for (let i = 0; i < 500 && cleanPausedMemory.mock.calls.length < times; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  expect(cleanPausedMemory).toHaveBeenCalledTimes(times);
  cleanPausedMemory.mockClear();
}
/** Lets the minute after the last mark pass. It brings back none that is gone. */
const wait = () =>
  mongoose.models.MemoryErasure.updateOne(
    { _id: user, since: { $exists: true } },
    { $set: { since: ago(2 * MINUTE), at: ago(2 * MINUTE) } },
  );
async function nextRound(): Promise<void> {
  await wait();
  await methods.eraseStoredMemories();
}

async function chat(sources: string[] | undefined = GONE, owner = user) {
  const conversationId = crypto.randomUUID();
  const updatedAt = ago(5 * MINUTE);
  const shared = { user: owner, conversationId, updatedAt, createdAt: updatedAt };
  await rows('conversations').insertOne({
    ...shared,
    title: 'Chat',
    contextAnchor: [other, entry(sources)],
  });
  await rows('messages').insertMany([
    { ...shared, messageId: crypto.randomUUID(), contextUpdates: [entry(sources)] },
    { ...shared, messageId: crypto.randomUUID(), contextAnchor: [entry(sources), other] },
  ]);
  return { conversationId, updatedAt };
}

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
  createModels(mongoose);
  methods = createMethods(mongoose, { cleanPausedMemory });
  await mongoose.models.MemoryErasure.init();
});
afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});
beforeEach(async () => {
  cleanPausedMemory.mockReset().mockResolvedValue(undefined);
  for (const { name } of await mongoose.connection.db!.listCollections().toArray()) {
    await rows(name).deleteMany({});
  }
  const { insertedId } = await rows('users').insertOne({ email: 'a@b.c', tenantId: 'tenant' });
  user = String(insertedId);
});

describe('a memory that is deleted or changed', () => {
  const idOf = async () => String((await methods.getUserMemories({ userId: user }))[0]._id);
  const ways: [string, () => Promise<unknown>][] = [
    ['deleted by key', () => methods.deleteMemory({ userId: user, key: 'home' })],
    ['deleted by id', async () => methods.deleteMemoryById({ userId: user, id: await idOf() })],
    ['changed by key', () => methods.setMemory({ userId: user, key: 'home', value: 'new' })],
    [
      'changed by id',
      async () => methods.setMemoryById({ userId: user, id: await idOf(), value: 'new' }),
    ],
    [
      'changed by a run',
      () => methods.setMemory({ userId: user, key: 'home', value: 'new', bundled: true }),
    ],
    ['deleted by a run', () => methods.deleteMemory({ userId: user, key: 'home', bundled: true })],
  ];

  it.each(ways)('is removed from what chats keep when %s', async (_way, change) => {
    await methods.createMemory({ userId: user, key: 'home', value: TEXT });
    const { conversationId, updatedAt } = await chat(await methods.getMemorySources(user));
    await rows('conversations').insertOne({
      user,
      contextAnchor: [{ key: 'memory', value: TEXT }],
    });

    await change();
    await settled();

    expect(await stored()).toEqual([]);
    expect(await pending()).toBe(true);
    await nextRound();
    expect(await pending()).toBe(false);
    const row = await rows('conversations').findOne({ conversationId });
    expect(row).toMatchObject({ contextAnchor: [other], updatedAt });
    const messages = await rows('messages').find({ conversationId }).toArray();
    expect(
      messages.map(({ contextUpdates, contextAnchor }) => contextUpdates ?? contextAnchor),
    ).toEqual([[], [other]]);
    expect(cleanPausedMemory).toHaveBeenCalledWith(
      user,
      'tenant',
      await methods.getMemorySources(user),
    );
  });

  it('is removed when it gets another key', async () => {
    await methods.createMemory({ userId: user, key: 'home', value: TEXT });
    await chat(await methods.getMemorySources(user));
    await methods.setMemoryById({ userId: user, id: await idOf(), key: 'place', value: TEXT });
    await settled();
    expect(await stored()).toEqual(['memoryentries']);
  });

  it('leaves the chats of other people alone', async () => {
    await methods.createMemory({ userId: user, key: 'home', value: TEXT });
    await chat(GONE, String(new mongoose.Types.ObjectId()));
    await methods.deleteMemory({ userId: user, key: 'home' });
    await settled();
    expect(await stored()).toEqual(['conversations', 'messages', 'messages']);
  });
});

describe('another memory that is deleted', () => {
  it('leaves what chats keep of the ones that stay', async () => {
    await methods.createMemory({ userId: user, key: 'home', value: TEXT });
    await chat(await methods.getMemorySources(user));
    await methods.createMemory({ userId: user, key: 'job', value: 'cook', agentId: 'agent' });
    await methods.deleteMemory({ userId: user, key: 'job', agentId: 'agent' });
    await settled();
    expect(await stored()).toEqual(['conversations', 'memoryentries', 'messages', 'messages']);
  });
});

describe('without a memory that goes', () => {
  it('writes no mark and cleans nothing', async () => {
    await chat();
    await methods.setMemory({ userId: user, key: 'home', value: 'new' });
    await methods.setMemory({ userId: user, key: 'home', value: 'new' });
    await methods.deleteMemory({ userId: user, key: 'missing' });
    await methods.deleteMemoryById({ userId: user, id: user });
    expect(await rows('memoryerasures').countDocuments()).toBe(0);
    expect(await stored()).toHaveLength(3);
  });

  it('leaves no mark behind for a deleted account', async () => {
    await methods.createMemory({ userId: user, key: 'home', value: TEXT });
    await methods.deleteMemory({ userId: user, key: 'home' });
    await settled();
    await methods.deleteAllUserMemories(user);
    expect(await rows('memoryerasures').countDocuments()).toBe(0);
  });
});

describe('cleaning', () => {
  beforeEach(() => methods.createMemory({ userId: user, key: 'home', value: TEXT }));

  it('deletes the memory even when cleaning fails, and is done later', async () => {
    await chat();
    cleanPausedMemory.mockRejectedValueOnce(new Error('no Redis'));
    await expect(methods.deleteMemory({ userId: user, key: 'home' })).resolves.toEqual({
      ok: true,
    });
    while (cleanPausedMemory.mock.calls.length === 0) await new Promise(setImmediate);
    await methods.eraseStoredMemories();
    expect(await pending()).toBe(true);
    await nextRound();
    expect(await pending()).toBe(false);
    expect(await methods.getUserMemories({ userId: user })).toEqual([]);
  });

  it('deletes nothing when the mark cannot be written', async () => {
    jest
      .spyOn(mongoose.models.MemoryErasure, 'updateOne')
      .mockRejectedValueOnce(new Error('connection lost') as never);
    await expect(methods.deleteMemory({ userId: user, key: 'home' })).rejects.toThrow(
      'connection lost',
    );
    expect(await methods.getUserMemories({ userId: user })).toHaveLength(1);
  });

  it('is done by the next server when one stops before it', async () => {
    await chat();
    const stopped = { findById: () => Promise.reject(new Error('stopped')) };
    const read = jest
      .spyOn(mongoose.models.MemoryErasure, 'findById')
      .mockReturnValueOnce({ lean: stopped.findById } as never);
    await methods.deleteMemory({ userId: user, key: 'home' });
    while (read.mock.calls.length === 0) await new Promise(setImmediate);
    read.mockRestore();
    expect(await stored()).toHaveLength(3);
    await nextRound();
    expect(await stored()).toEqual([]);
  });

  it('may be done by two servers at once', async () => {
    for (let i = 0; i < 20; i++) await chat();
    const second = createMethods(mongoose, { cleanPausedMemory });
    await methods.setMemory({ userId: user, key: 'two', value: TEXT });
    await Promise.all([
      methods.deleteMemory({ userId: user, key: 'home' }),
      second.deleteMemory({ userId: user, key: 'two' }),
    ]);
    await settled(2);
    await wait();
    await Promise.all([methods.eraseStoredMemories(), second.eraseStoredMemories()]);
    expect(await pending()).toBe(false);
    expect(await stored()).toEqual([]);
    expect(await rows('conversations').countDocuments({ 'contextAnchor.key': 'artifacts' })).toBe(
      20,
    );
  });

  it('is done once for the changes of a run within a minute, and at once for the page', async () => {
    const change = (value: string, bundled?: boolean) =>
      methods.setMemory({ userId: user, key: 'home', value, bundled });
    await change('1', true);
    await settled();
    for (const value of ['2', '3', '4']) await change(value, true);
    await chat();
    await methods.eraseStoredMemories();
    expect(cleanPausedMemory).not.toHaveBeenCalled();
    expect(await stored()).toHaveLength(3);

    await change('5');
    await settled();
    expect(await stored()).toEqual([]);

    const revision = async () =>
      (await rows('memoryerasures').findOne<{ revision: number }>({}))!.revision;
    const before = await revision();
    await change('6', true);
    /** Marked once before the change and once after it. */
    while ((await revision()) < before + 2) await new Promise(setImmediate);
    await nextRound();
    expect(cleanPausedMemory).toHaveBeenCalledTimes(1);
    expect(await pending()).toBe(false);
  });

  it('covers a memory that another server has marked and not changed yet', async () => {
    await methods.createMemory({ userId: user, key: 'job', value: 'cook' });
    await chat(await methods.getMemorySources(user));
    const { MemoryEntry } = mongoose.models;
    const remove = MemoryEntry.deleteMany.bind(MemoryEntry);
    let goOn = () => {};
    const halted = new Promise<void>((resolve) => (goOn = resolve));
    const reached = new Promise<void>((resolve) => {
      jest.spyOn(MemoryEntry, 'deleteMany').mockImplementationOnce(((filter: object) => {
        resolve();
        /** It stops for good once its memory is gone. */
        return halted.then(async () => {
          await remove(filter);
          throw new Error('stopped');
        });
      }) as never);
    });
    const slow = methods.deleteMemory({ userId: user, key: 'home' }).catch(() => undefined);
    await reached;
    const second = createMethods(mongoose, { cleanPausedMemory });
    await second.setMemory({ userId: user, key: 'job', value: 'baker' });
    await settled();
    await chat(await methods.getMemorySources(user));
    goOn();
    await slow;

    expect(await stored()).toHaveLength(3);
    await nextRound();
    expect(await stored()).toEqual([]);
  });
});

describe('two writers of one memory', () => {
  /** Lets another server write at the moment this one has looked at the memory. */
  const between = (method: 'findOne' | 'updateOne', write: () => Promise<unknown>) => {
    const { MemoryEntry } = mongoose.models;
    const original = (MemoryEntry[method] as (...args: unknown[]) => never).bind(MemoryEntry);
    jest.spyOn(MemoryEntry, method).mockImplementationOnce(((...args: unknown[]) => {
      const query = original(...args) as { lean: () => Promise<unknown> } & Promise<unknown>;
      const after = async (result: Promise<unknown>) => {
        const found = await result;
        await write();
        return found;
      };
      return method === 'findOne'
        ? { lean: () => after(query.lean()) }
        : after(query as Promise<unknown>);
    }) as never);
  };
  const told = async () => chat(await methods.getMemorySources(user));

  it('leave nothing of a value that came and went in between', async () => {
    const second = createMethods(mongoose, { cleanPausedMemory });
    const other = async () => {
      await rows('memoryentries').deleteMany({});
      await second.createMemory({ userId: user, key: 'home', value: TEXT });
      await told();
    };
    await methods.createMemory({ userId: user, key: 'home', value: 'new' });
    /** Whichever it asks first, the other server answers right after. */
    between('findOne', other);
    between('updateOne', other);
    await methods.setMemory({ userId: user, key: 'home', value: 'new' });
    jest.restoreAllMocks();
    expect(await methods.getUserMemories({ userId: user })).toMatchObject([{ value: 'new' }]);
    await settled();
    expect(await stored()).toEqual([]);
  });

  it('leave nothing of it by id either', async () => {
    await methods.createMemory({ userId: user, key: 'home', value: 'new' });
    const [{ _id }] = await methods.getUserMemories({ userId: user });
    between('findOne', async () => {
      await rows('memoryentries').updateOne({ _id }, { $set: { value: TEXT } });
      await told();
    });
    await methods.setMemoryById({ userId: user, id: String(_id), value: 'new' });
    await settled();
    expect(await stored()).toEqual([]);
  });
});

describe('a turn that stores what it read before a change', () => {
  const save = async () => {
    const sources = await methods.getMemorySources(user);
    return async () => {
      const conversationId = crypto.randomUUID();
      const messageId = crypto.randomUUID();
      await methods.saveConvo({ userId: user }, { conversationId, title: 'Chat' } as never);
      await methods.saveMessage(
        { userId: user },
        { conversationId, messageId, text: 'Hi', isCreatedByUser: true, sender: 'User' },
        { contextUpdates: [entry(sources)] },
      );
      await methods.setMessageContextAnchor({ user, messageId, anchor: [entry(sources)] });
      await methods.setConvoContextAnchor({
        user,
        conversationId,
        anchor: [entry(sources), other],
      });
    };
  };

  it('does not keep it, while later turns keep theirs', async () => {
    await methods.createMemory({ userId: user, key: 'home', value: TEXT });
    const early = await save();
    await methods.setMemory({ userId: user, key: 'home', value: 'new' });
    await settled();
    await nextRound();
    await early();
    expect(await stored()).toEqual([]);
    expect(await pending()).toBe(false);

    const late = await save();
    await late();
    expect(await stored()).toEqual(['conversations', 'messages']);
  });

  describe('and cannot be checked', () => {
    const fail = () =>
      jest.spyOn(mongoose.models.MemoryEntry, 'find').mockImplementation(() => {
        throw new Error('connection lost');
      });
    const gone = async () => {
      await methods.createMemory({ userId: user, key: 'home', value: TEXT });
      const early = await save();
      await methods.deleteMemory({ userId: user, key: 'home' });
      await settled();
      await nextRound();
      return early;
    };

    it('is left to the next cleaning', async () => {
      const early = await gone();
      fail();
      await early();
      jest.restoreAllMocks();
      expect(await pending()).toBe(true);
      await nextRound();
      expect(await stored()).toEqual([]);
    });

    it('fails when no mark can be left either, and is checked again when repeated', async () => {
      const early = await gone();
      fail();
      jest
        .spyOn(mongoose.models.MemoryErasure, 'updateOne')
        .mockRejectedValue(new Error('connection lost') as never);
      await expect(early()).rejects.toMatchObject({ code: 'MEMORY_CHECK_FAILED' });
      jest.restoreAllMocks();
      const { conversationId } = (await rows('messages').findOne({}))!;
      const sources = GONE;
      await rows('conversations').updateOne(
        { conversationId },
        { $set: { contextAnchor: [entry(sources)] } },
      );
      const anchor = [entry(sources)];
      expect(await methods.setConvoContextAnchor({ user, conversationId, anchor })).toBe(true);
      expect(await stored()).not.toContain('conversations');
    });
  });
});

describe('checkpoints', () => {
  const line = `Memory about the user changed:\nAdded:\n[2027-01-02]. ["value": "${TEXT} \\ ☕"]`;
  const longer = `${line}\n\n[2027-01-02]. and "tea"`;
  const text = (lines: string[]) =>
    `<context_update>\n${['Date', ...lines].join('\n')}\n</context_update>\nHello`;
  const bytes = (value: unknown) => ({ type: 'json', bytes: Buffer.from(JSON.stringify(value)) });
  const memoryOf = (sources: string[]) => ({
    userId: user,
    sources,
    lines: describeLines([line, longer]),
  });
  const save = async (
    sources: string[],
    checkpointNs = createCheckpointNamespace(user, 'tenant'),
  ) => {
    const repository = createMongoCheckpointRepository();
    const identity = { threadId: 'thread', checkpointNs, checkpointId: 'one' };
    const state = { messages: [text([line, longer]), 'answer'] };
    await repository.save(
      identity,
      {
        identity,
        checkpoint: bytes(state),
        metadata: bytes({}),
        metadataSearch: {},
        memory: memoryOf(sources),
      },
      {},
    );
    const write = (taskId: string, memory?: CheckpointMemory) =>
      repository.saveWrites(
        identity,
        [{ taskId, index: 0, channel: 'messages', value: bytes(state) }],
        { replace: false, memory },
      );
    await write('task');
    const read = async () => {
      const [row, writes] = [await repository.get(identity), await repository.readWrites(identity)];
      return [row!.checkpoint, ...writes.map(({ value }) => value)].map((value) =>
        JSON.parse(Buffer.from(value.bytes).toString('utf8')),
      );
    };
    return { read, write };
  };
  const cleaned = { messages: [text([]), 'answer'] };
  const remember = async () => {
    await methods.createMemory({ userId: user, key: 'home', value: TEXT });
    return methods.getMemorySources(user);
  };
  const forget = async () => {
    await methods.deleteMemory({ userId: user, key: 'home' });
    await settled();
  };

  it('lose exactly the lines of the memory', async () => {
    const { read } = await save(await remember());
    expect(await stored()).toHaveLength(3);
    await forget();
    expect(await stored()).toEqual([]);
    expect(await read()).toEqual([cleaned, cleaned]);
  });

  it('give no old memory to a run that goes on before they are cleaned', async () => {
    const { read } = await save(await remember());
    await rows('memoryentries').deleteMany({});
    expect(await read()).toEqual([cleaned, cleaned]);
    expect(await stored()).toEqual([]);
  });

  it('do not keep a memory that changed before they were stored', async () => {
    const sources = await remember();
    await forget();
    await save(sources);
    const row = await rows('checkpoints').findOne({});
    const text = Buffer.from(row!.checkpoint.value()).toString('utf8');
    expect(JSON.parse(text)).toEqual(cleaned);
    expect(JSON.stringify(row)).not.toContain(TEXT);
  });

  it('lose the lines of a write that comes after the cleaning', async () => {
    const sources = await remember();
    const { read, write } = await save(sources);
    await forget();

    await write('read', undefined);
    expect(await read()).toEqual([cleaned, cleaned, cleaned]);
    await write('cleaned', undefined);
    await nextRound();
    expect(await stored()).toEqual([]);
    await write('checked', memoryOf(sources));
    expect(await stored()).toEqual([]);
  });

  it('keep the lines of a memory that stays', async () => {
    await save(await remember());
    await methods.createMemory({ userId: user, key: 'job', value: 'cook' });
    await methods.deleteMemory({ userId: user, key: 'job' });
    await settled();
    expect(await stored()).toHaveLength(3);
  });
});

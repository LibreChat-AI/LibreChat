import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { IContextEntry } from '~/types';
import type { AllMethods } from './index';
import { createMongoCheckpointRepository } from '~/checkpoints/mongo';
import { createCheckpointNamespace } from '~/checkpoints/identity';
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
async function settled(): Promise<void> {
  for (let i = 0; i < 200 && (await pending()); i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  expect(await pending()).toBe(false);
}
/** Lets the minute between two cleanings pass. */
const wait = (fields = ['since', 'at']) =>
  mongoose.models.MemoryErasure.updateOne(
    { _id: user },
    { $set: Object.fromEntries(fields.map((name) => [name, ago(2 * MINUTE)])) },
  );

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
    await wait();
    await methods.eraseStoredMemories();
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
    await wait();
    await methods.eraseStoredMemories();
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
    await wait(['since']);
    await Promise.all([methods.eraseStoredMemories(), second.eraseStoredMemories()]);
    await settled();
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
    expect(cleanPausedMemory).toHaveBeenCalledTimes(1);
    expect(await pending()).toBe(true);

    await change('5');
    await settled();
    expect(cleanPausedMemory).toHaveBeenCalledTimes(2);
    expect(await stored()).toEqual([]);

    await change('6', true);
    await wait();
    await methods.eraseStoredMemories();
    expect(cleanPausedMemory).toHaveBeenCalledTimes(3);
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
    await early();
    expect(await stored()).toEqual([]);
    expect(await pending()).toBe(false);

    const late = await save();
    await late();
    expect(await stored()).toEqual(['conversations', 'messages']);
  });
});

describe('checkpoints', () => {
  const line = `Memory about the user changed:\nAdded:\n[2027-01-02]. ["value": "${TEXT} \\ ☕"]`;
  const longer = `${line}\n\n[2027-01-02]. and "tea"`;
  const text = (lines: string[]) =>
    `<context_update>\n${['Date', ...lines].join('\n')}\n</context_update>\nHello`;
  const bytes = (value: unknown) => ({ type: 'json', bytes: Buffer.from(JSON.stringify(value)) });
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
        memory: { userId: user, sources, lines: [line, longer] },
      },
      {},
    );
    await repository.saveWrites(
      identity,
      [{ taskId: 'task', index: 0, channel: 'messages', value: bytes(state) }],
      { replace: false },
    );
    return async () => {
      const [row, [write]] = [
        await repository.get(identity),
        await repository.readWrites(identity),
      ];
      return [row!.checkpoint, write.value].map((value) =>
        JSON.parse(Buffer.from(value.bytes).toString('utf8')),
      );
    };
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
    const read = await save(await remember());
    expect(await stored()).toHaveLength(3);
    await forget();
    expect(await stored()).toEqual([]);
    expect(await read()).toEqual([cleaned, cleaned]);
  });

  it('give no old memory to a run that goes on before they are cleaned', async () => {
    const read = await save(await remember());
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
    expect(row).not.toHaveProperty('lc_memory');
  });

  it('keep the lines of a memory that stays', async () => {
    await save(await remember());
    await methods.createMemory({ userId: user, key: 'job', value: 'cook' });
    await methods.deleteMemory({ userId: user, key: 'job' });
    await settled();
    expect(await stored()).toHaveLength(3);
  });
});

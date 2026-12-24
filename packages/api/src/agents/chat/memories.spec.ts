import { EImageOutputType, FileSources, MemoryAccess, MemoryScope } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import { createMemoryReader, readMemorySnapshots, runsMemoryStep } from './memories';
import { asTurn } from './turn.helper';

type Input = Parameters<typeof createMemoryReader>[0];

const user = {
  _id: 'user-1',
  id: 'user-1',
  role: 'USER',
  email: 'user@example.com',
  emailVerified: true,
  provider: 'local',
};
const primary = { id: 'first', tools: [] };
const editor = { id: 'editor', tools: ['memory'] };
const isolated = { id: 'isolated', tools: ['memory'], memory_scope: MemoryScope.agent };
const memories = { withKeys: 'note: green', withoutKeys: 'green' };
const extracting = { memory: { agent: { id: 'extractor', enabled: true } } } as AppConfig;
const filtering: AppConfig = {
  config: {},
  fileStrategy: FileSources.local,
  imageOutputType: EImageOutputType.PNG,
  filters: {
    memories: {
      pii: { starterPatterns: [], customPatterns: [{ id: 'x', label: 'x', regex: 'x' }] },
    },
  },
};

function setup(config?: AppConfig, input: Partial<Input> = {}) {
  const getFormattedMemories = jest.fn(async () => ({
    withKeys: 'own: blue',
    withoutKeys: 'blue',
  }));
  const getUserMemories = jest.fn(async () => []);
  const read = createMemoryReader({
    req: { user, config },
    primary,
    memories,
    getUserMemories,
    getFormattedMemories,
    ...input,
  });
  return { read, getFormattedMemories, getUserMemories };
}

describe('createMemoryReader', () => {
  it('tells the first agent the values, without the keys it cannot use', async () => {
    const { read, getFormattedMemories, getUserMemories } = setup();
    const { context, contents } = await read(primary);
    expect(context).toMatch(/about the user:\ngreen$/);
    expect(contents).toEqual(['green']);
    expect(getFormattedMemories).not.toHaveBeenCalled();
    expect(getUserMemories).not.toHaveBeenCalled();
  });

  it('tells an agent that can change memories their keys', async () => {
    expect((await setup().read(editor)).context).toMatch(/about the user:\nnote: green$/);
  });

  it('tells another agent nothing, unless a memory agent is set up', async () => {
    const other = { id: 'other', tools: [] };
    expect(await setup().read(other)).toEqual({ contents: [] });
    expect((await setup(extracting).read(other)).context).toMatch(/about the user:\ngreen$/);
  });

  it('tells every agent what its owner chose, the first one or not', async () => {
    const { read } = setup(extracting);
    for (const { id } of [primary, editor]) {
      const chosen = { id, memory_access: MemoryAccess.read };
      expect((await setup().read(chosen)).context).toMatch(/about the user:\ngreen$/);
      const refused = { id, tools: ['memory'], memory_access: MemoryAccess.none };
      expect(await read(refused)).toEqual({ contents: [] });
    }
  });

  it('tells an event of an API key nothing until the owner of the agent chooses', async () => {
    const { read } = setup(extracting, { req: { user, ...asTurn({ reader: 'key' }) } });
    expect(await read(primary)).toEqual({ contents: [] });
    const chosen = { ...primary, memory_access: MemoryAccess.read };
    expect((await read(chosen)).context).toMatch(/about the user:\ngreen$/);
    expect((await read(editor)).context).toMatch(/about the user:\nnote: green$/);
  });

  it('reads the memories of an agent that keeps its own', async () => {
    const { read, getFormattedMemories } = setup();
    expect((await read(isolated)).context).toMatch(/about the user:\nown: blue$/);
    expect(getFormattedMemories).toHaveBeenCalledWith({ userId: 'user-1', agentId: 'isolated' });
  });

  it('tells no agent anything when the person may not use memories', async () => {
    const { read, getFormattedMemories } = setup(undefined, { memories: undefined });
    for (const agent of [primary, editor, isolated]) {
      expect(await read(agent)).toEqual({ contents: [] });
    }
    expect(getFormattedMemories).not.toHaveBeenCalled();
  });

  it('goes on without the memories of an agent that cannot be read', async () => {
    const getFormattedMemories = jest.fn().mockRejectedValue(new Error('database down'));
    expect(await setup(undefined, { getFormattedMemories }).read(isolated)).toEqual({
      contents: [],
    });
  });

  it('hands every entry to the content filter, and reads them once', async () => {
    const entry = { key: 'note', value: 'green' };
    const getUserMemories = jest.fn().mockResolvedValue([entry]);
    const { read } = setup(filtering, { getUserMemories });
    expect((await read(primary)).contents).toEqual([entry, 'green']);
    await read(editor);
    expect(getUserMemories).toHaveBeenCalledTimes(1);
  });

  it('reads the text and the entries to filter at the same time', async () => {
    const { read, getUserMemories, getFormattedMemories } = setup(filtering, {
      memories: undefined,
      allowed: true,
    });
    const reading = read(primary);
    expect(getFormattedMemories).toHaveBeenCalledTimes(1);
    expect(getUserMemories).toHaveBeenCalledTimes(1);
    expect((await reading).context).toMatch(/about the user:\nblue$/);
  });

  it('reads no entries to filter for a person who may not use memories', async () => {
    const { read, getUserMemories } = setup(filtering, { memories: undefined });
    expect(await read(primary)).toEqual({ contents: [] });
    expect(getUserMemories).not.toHaveBeenCalled();
  });

  it('refuses when the entries to filter cannot be read', async () => {
    const getUserMemories = jest.fn().mockRejectedValue(new Error('database down'));
    await expect(setup(filtering, { getUserMemories }).read(primary)).rejects.toThrow();
  });
});

describe('runsMemoryStep', () => {
  const runs = (agent: object, turn = {}, config = extracting) =>
    runsMemoryStep({ user, config, ...turn }, { ...primary, ...agent });
  const byKey = asTurn({ reader: 'key' });

  it('runs where the deployment has it on and the owner did not choose never', () => {
    expect(runs({})).toBe(true);
    expect(runs({ memory_access: MemoryAccess.read })).toBe(true);
    expect(runs({ memory_access: MemoryAccess.none })).toBe(false);
    expect(runs({}, {}, {} as AppConfig)).toBe(false);
  });

  it('waits for the choice of the owner when an API key started the run', () => {
    expect(runs({}, byKey)).toBe(false);
    expect(runs({ memory_access: MemoryAccess.read }, byKey)).toBe(true);
  });
});

describe('readMemorySnapshots', () => {
  const snapshot = (input: Partial<Parameters<typeof readMemorySnapshots>[0]> = {}) =>
    readMemorySnapshots({
      req: { user },
      agents: [primary, editor, isolated],
      primary,
      memories,
      getFormattedMemories: jest.fn(async () => ({
        withKeys: 'own: blue',
        withoutKeys: 'blue',
      })),
      ...input,
    });

  it('holds each pool that an agent of the run is told, once', async () => {
    expect(await snapshot()).toEqual([
      { scope: 'isolated', withKeys: 'own: blue', withoutKeys: 'blue' },
      { scope: 'shared', ...memories },
    ]);
  });

  it('leaves out the pool of an agent that is told nothing', async () => {
    const refused = { ...primary, memory_access: MemoryAccess.none };
    const other = { id: 'other', memory_scope: MemoryScope.agent, tools: [] };
    expect(await snapshot({ primary: refused, agents: [refused, other] })).toEqual([]);
  });

  it('holds nothing for an event of an API key until the owner chooses', async () => {
    const req = { user, ...asTurn({ reader: 'key' }) };
    expect(await snapshot({ req, agents: [primary] })).toEqual([]);
    const chosen = { ...primary, memory_access: MemoryAccess.read };
    const told = await snapshot({ req, primary: chosen, agents: [chosen] });
    expect(told).toEqual([{ scope: 'shared', ...memories }]);
  });

  it('is empty when the person may not use memories', async () => {
    const getFormattedMemories = jest.fn();
    expect(await snapshot({ memories: undefined, getFormattedMemories })).toEqual([]);
    expect(getFormattedMemories).not.toHaveBeenCalled();
  });
});

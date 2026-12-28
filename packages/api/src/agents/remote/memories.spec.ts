import { MemoryAccess, MemoryScope } from 'librechat-data-provider';
import type { RemoteMemoryDb } from './memories';
import { getBackgroundResponseWorkerRecord } from '../responses/worker';
import { openRemoteMemories } from './memories';

jest.mock('../responses/worker', () => ({ getBackgroundResponseWorkerRecord: jest.fn() }));

type Req = Parameters<typeof openRemoteMemories>[0]['req'];

const user = { id: 'user-1', role: 'USER' };
const remembering = { memory: { personalize: true } };
const agent = { id: 'first', tools: [] };
const editor = { id: 'first', memoryToolsRegistered: true };

/** Each way an API run can start, by the background record it runs from, if any. */
const entries = {
  'a direct call': undefined,
  'a background call': { requestKey: 'mine', key: {} },
  'an A2A task': { requestKey: 'a2a:1', key: {} },
  'a private Slack chat': { requestKey: 'channel:1', key: { binding: { kind: 'channel_run' } } },
  'a call named like a Slack run': { requestKey: 'channel:1', key: {} },
};
type Entry = keyof typeof entries;
const slack: Entry = 'a private Slack chat';

function setup({
  entry = 'a direct call',
  withheld = false,
  personalization,
  use = true,
  config = remembering,
  value = 'blue',
  primary = { id: 'first' },
}: {
  entry?: Entry;
  withheld?: boolean;
  personalization?: { memories: boolean };
  use?: boolean;
  config?: object;
  value?: string;
  primary?: Parameters<typeof openRemoteMemories>[0]['primary'];
} = {}) {
  const started = entries[entry];
  jest.mocked(getBackgroundResponseWorkerRecord).mockReturnValue(
    (started && {
      userId: user.id,
      sourceKeyId: 'key-1',
      requestKey: started.requestKey,
    }) as ReturnType<typeof getBackgroundResponseWorkerRecord>,
  );
  const db = {
    getRoleByName: jest.fn(async () => ({ permissions: { MEMORIES: { USE: use } } })),
    getUserMemories: jest.fn(async () => [{ key: 'likes', value }]),
    getFormattedMemories: jest.fn(async () => ({
      withKeys: value && `likes: ${value}`,
      withoutKeys: value,
      totalTokens: 1,
    })),
    getAgentApiKeyById: jest.fn(async () => started?.key ?? null),
  };
  const memories = openRemoteMemories(
    {
      req: { user: { ...user, personalization }, config } as unknown as Req,
      primary,
      withheld,
    },
    db as unknown as RemoteMemoryDb,
  );
  return { ...memories, db };
}

describe('the memories that a stable context starts from', () => {
  it('are those of the first agent, if it may read them', async () => {
    const { rights, load, db } = setup({
      primary: { ...agent, memory_access: MemoryAccess.read },
    });
    await expect(rights()).resolves.toEqual({ allowed: true, reader: 'key' });
    await expect(load()).resolves.toMatchObject({ withoutKeys: 'blue' });
    expect(db.getFormattedMemories).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['an agent that has none', { primary: agent }],
    ['a request that keeps them out', { withheld: true }],
    ['a person who turned them off', { personalization: { memories: false } }],
    ['a role without the right', { use: false }],
  ])('are not read for %s', async (_name, options) => {
    const primary = { ...agent, memory_access: MemoryAccess.read };
    const { load, db } = setup({ primary, ...options });
    await expect(load()).resolves.toBeUndefined();
    expect(db.getFormattedMemories).not.toHaveBeenCalled();
  });
});

describe('what an agent of an API run is told about the person', () => {
  it.each(Object.keys(entries) as Entry[])(
    'follows the choice of the owner in %s',
    async (entry) => {
      const { read } = setup({ entry });
      const reads = await read({ ...agent, memory_access: MemoryAccess.read });
      expect(reads.context).toMatch(/about the user:\nblue$/);
      expect(await read({ ...agent, memory_access: MemoryAccess.none })).toEqual({ contents: [] });
      expect((await read(editor)).context).toMatch(/about the user:\nlikes: blue$/);
      expect(await read({ ...editor, memory_access: MemoryAccess.none })).toEqual({ contents: [] });
    },
  );

  it.each(Object.keys(entries) as Entry[])(
    'is nothing without a choice, except in a private Slack chat (%s)',
    async (entry) => {
      const { context } = await setup({ entry }).read(agent);
      expect(context?.endsWith('blue') ?? false).toBe(entry === slack);
    },
  );

  it('is nothing for another agent without a choice, also in a private Slack chat', async () => {
    const { read } = setup({ entry: slack });
    expect(await read({ ...agent, id: 'second' })).toEqual({ contents: [] });
    const chosen = { ...agent, id: 'second', memory_access: MemoryAccess.read };
    expect((await read(chosen)).context).toContain('blue');
  });

  it.each([
    ['the person turned memories off', { personalization: { memories: false } }],
    ['their role may not use memories', { use: false }],
    ['the deployment turned memories off', { config: { memory: { disabled: true } } }],
    ['the deployment has no memories', { config: {} }],
    ['the request keeps them out', { withheld: true }],
  ])('is nothing when %s, whatever the agent may do', async (_why, given) => {
    for (const entry of Object.keys(entries) as Entry[]) {
      const { read, db } = setup({ entry, ...given });
      for (const one of [agent, editor, { ...agent, memory_access: MemoryAccess.read }]) {
        expect((await read(one)).context).toBeUndefined();
      }
      expect(db.getFormattedMemories).not.toHaveBeenCalled();
    }
  });

  it('comes from the pool of an agent that keeps its own, and is read once', async () => {
    const { read, db } = setup();
    const own = { ...editor, memory_scope: MemoryScope.agent };
    await Promise.all([read(own), read(own)]);
    expect(db.getFormattedMemories.mock.calls).toEqual([[{ userId: 'user-1', agentId: 'first' }]]);
    expect(db.getRoleByName).toHaveBeenCalledTimes(1);
    expect(db.getAgentApiKeyById).not.toHaveBeenCalled();
  });

  it('says that nothing is saved yet to an agent that can save', async () => {
    const { context } = await setup({ value: '' }).read(editor);
    expect(context).toBeTruthy();
    expect(context).not.toContain('# Existing memory about the user:');
  });
});

describe('a filter for memories in an API run', () => {
  const filtering = (fields?: string[]) => ({
    ...remembering,
    filters: {
      memories: {
        pii: {
          starterPatterns: [],
          customPatterns: [{ id: 'paint', label: 'paint word', regex: 'PAINT|likes' }],
          ...(fields && { fields }),
        },
      },
    },
  });
  const reader = { ...agent, memory_access: MemoryAccess.read };

  it('refuses the run for a memory that it blocks, read only or not', async () => {
    const { read } = setup({ config: filtering(['value']), value: 'PAINT' });
    await expect(read(reader)).rejects.toMatchObject({ name: 'ContentFilterError' });
    await expect(read(editor)).rejects.toMatchObject({ name: 'ContentFilterError' });
  });

  it('applies to keys and values apart', async () => {
    const allowed = setup({ config: filtering(['value']) });
    expect((await allowed.read(editor)).context).toContain('likes: blue');
    const { read } = setup({ config: filtering(['key']) });
    await expect(read(editor)).rejects.toMatchObject({ name: 'ContentFilterError' });
  });

  it('refuses the run when the entries it applies to cannot be read', async () => {
    const { read, db } = setup({ config: filtering() });
    db.getUserMemories.mockRejectedValue(new Error('database down'));
    await expect(read(reader)).rejects.toThrow('database down');
  });

  it('gets the entries beside the text when the memories are loaded first', async () => {
    const { load, read, db } = setup({ config: filtering(), primary: reader });
    let answer = () => {};
    const slow = new Promise<void>((resolve) => (answer = resolve));
    db.getFormattedMemories.mockImplementation(async () => {
      await slow;
      return { withKeys: 'likes: blue', withoutKeys: 'blue', totalTokens: 1 };
    });
    const loading = load();
    await new Promise(setImmediate);
    expect(db.getUserMemories).toHaveBeenCalledTimes(1);
    answer();
    await expect(loading).resolves.toMatchObject({ withoutKeys: 'blue' });
    await expect(read(reader)).rejects.toMatchObject({ name: 'ContentFilterError' });
    expect(db.getUserMemories).toHaveBeenCalledTimes(1);
    expect(db.getFormattedMemories).toHaveBeenCalledTimes(1);
  });

  it('still refuses the run when the entries failed while the memories were loaded', async () => {
    const { load, read, db } = setup({ config: filtering(), primary: reader });
    db.getUserMemories.mockRejectedValue(new Error('database down'));
    await expect(load()).resolves.toMatchObject({ withoutKeys: 'blue' });
    await expect(read(reader)).rejects.toThrow('database down');
  });

  it('is not asked about memories that no agent is told', async () => {
    const { read } = setup({ config: filtering(), value: 'PAINT' });
    expect(await read(agent)).toEqual({ contents: [] });
  });
});

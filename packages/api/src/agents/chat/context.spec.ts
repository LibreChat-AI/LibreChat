import { logger } from '@librechat/data-schemas';
import { EImageOutputType, FileSources, MemoryAccess, MemoryScope } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { TurnContextHolder } from '../turnContext/prepare';
import type { TurnContextPin } from '../turnContext/pin';
import type { MCPManager } from '~/mcp/MCPManager';
import { createResumeContext } from './context';
import { asTurn } from './turn.helper';

type Input = Parameters<typeof createResumeContext>[0];

const user = {
  _id: 'user-1',
  id: 'user-1',
  role: 'USER',
  email: 'user@example.com',
  emailVerified: true,
  provider: 'local',
};
const base: AppConfig = {
  config: {},
  fileStrategy: FileSources.local,
  imageOutputType: EImageOutputType.PNG,
};
/** A turn whose prompt has the text of its files. */
const inPrompt = asTurn({ fileSearch: { offered: false, fullContext: true } });
const remembering: AppConfig = { ...base, memory: { personalize: true } };

function setup({
  config = remembering,
  use = true,
  search,
  ...rest
}: Partial<Input['req']> & { use?: boolean; search?: Input['search'] } = {}) {
  const getRoleByName = jest.fn().mockResolvedValue({ permissions: { MEMORIES: { USE: use } } });
  const getFormattedMemories = jest.fn(async () => ({
    withKeys: 'note: green',
    withoutKeys: 'green',
  }));
  const agent = { id: 'first', instructions: ' Be brief. ', additional_instructions: ' ' };
  const apply = createResumeContext({
    req: { user, config, ...inPrompt, ...rest },
    primary: agent,
    conversationId: 'conversation-1',
    mcpManager: {} as MCPManager,
    getRoleByName,
    getFormattedMemories,
    getUserMemories: jest.fn(async () => []),
    search,
  });
  return { agent, apply, getRoleByName, getFormattedMemories };
}

type Search = NonNullable<Input['search']>;
type SearchFile = Search['files'][number];

const paint: SearchFile = { file_id: 'paint', filename: 'paint.txt', embedded: true };
const earlier: SearchFile = { file_id: 'earlier', filename: 'earlier.txt', embedded: true };

/** The files of a chat without a saved agent, and what was searched for in which of them. */
function searching(input: Partial<Search> = {}) {
  const asked: { query: string; files: string[] }[] = [];
  const search: Search = {
    turn: { resendFiles: true },
    files: [paint],
    earlier: [],
    messages: [
      { messageId: 'question', text: 'Which colour?' },
      { messageId: 'reply', text: 'Paused' },
    ],
    messageId: 'question',
    createHandlers: (_req, query) => {
      const files: string[] = [];
      asked.push({ query, files });
      return {
        processFile: async (file) => void files.push(file.file_id),
        createContext: async () => `Found in ${files.join(' and ')}`,
      };
    },
    ...input,
  };
  return { asked, search };
}

describe('createResumeContext', () => {
  it('tells the agent what it knew before the pause: the memories, then its files', async () => {
    const { agent, apply } = setup();
    await apply(agent, 'File text');
    expect(agent.instructions).toBe('Be brief.');
    expect(agent.additional_instructions).toMatch(/about the user:\ngreen\n\nFile text$/);
  });

  it.each([
    ['the role may not use memories', { use: false }],
    ['the person turned them off', { user: { ...user, personalization: { memories: false } } }],
    ['they are disabled', { config: { ...base, memory: { disabled: true } } }],
  ])('leaves memories out when %s', async (_label, input) => {
    const { agent, apply, getFormattedMemories } = setup(input);
    await apply(agent, 'File text');
    expect(agent.additional_instructions).toBe('File text');
    expect(getFormattedMemories).not.toHaveBeenCalled();
  });

  it('reads nothing when memories are not set up', async () => {
    const { agent, apply, getRoleByName } = setup({ config: base });
    await apply(agent);
    expect(agent.additional_instructions).toBeUndefined();
    expect(getRoleByName).not.toHaveBeenCalled();
  });

  it('refuses the run when the content filter does not allow a memory', async () => {
    const pii = {
      starterPatterns: [],
      customPatterns: [{ id: 'colour', label: 'colour', regex: 'green' }],
    };
    const { agent, apply } = setup({ config: { ...remembering, filters: { memories: { pii } } } });
    await expect(apply(agent)).rejects.toMatchObject({ name: 'ContentFilterError' });
  });

  it('gives each agent the text found in the files again, searched for once', async () => {
    const { asked, search } = searching({ earlier: [earlier] });
    const { agent, apply } = setup({ config: base, search });
    const second = { id: 'second', instructions: 'Helper.', additional_instructions: '' };
    await Promise.all([apply(agent, 'File text'), apply(second)]);
    expect(agent.additional_instructions).toContain('Found in earlier and paint');
    expect(agent.additional_instructions).toContain('File text');
    expect(second.additional_instructions).toBe('Found in earlier and paint');
    expect(asked).toEqual([{ query: 'Which colour?', files: ['earlier', 'paint'] }]);
  });

  it.each<[string, Partial<Search>, string[]]>([
    [
      'earlier files that are not sent again',
      { earlier: [earlier], turn: { resendFiles: false } },
      ['paint'],
    ],
    [
      'earlier files the conversation leaves out',
      { earlier: [earlier], turn: { excludedFiles: ['earlier'] } },
      ['paint'],
    ],
    ['files that were not indexed', { files: [paint, { ...earlier, embedded: false }] }, ['paint']],
  ])('does not search %s', async (_label, input, files) => {
    const { asked, search } = searching(input);
    const { agent, apply } = setup({ config: base, search });
    await apply(agent);
    expect(asked).toEqual([{ query: 'Which colour?', files }]);
  });

  it.each<[string, Partial<Search>, boolean]>([
    ['for a turn whose prompt does not have the text of its files', {}, false],
    ['when no file is left to read', { files: [] }, true],
  ])('searches nothing %s', async (_label, input, fullContext) => {
    const { asked, search } = searching(input);
    const { agent, apply } = setup({
      config: base,
      search,
      ...asTurn({ fileSearch: { offered: false, fullContext } }),
    });
    await apply(agent);
    expect(agent.additional_instructions).toBeUndefined();
    expect(asked).toEqual([]);
  });

  it('goes on without the text when the search fails', async () => {
    const { search } = searching({
      earlier: [paint],
      createHandlers: () => ({
        processFile: async () => undefined,
        createContext: () => Promise.reject(new Error('search is down')),
      }),
    });
    const log = jest.spyOn(logger, 'error').mockImplementation(() => logger);
    const { agent, apply } = setup({ config: base, search });
    await apply(agent, 'File text');
    expect(agent.additional_instructions).toBe('File text');
    expect(log).toHaveBeenCalledTimes(1);
    const [, fields] = log.mock.calls[0] as unknown[];
    expect(fields).toMatchObject({ conversationId: 'conversation-1', files: 1 });
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/Which colour|paint/);
    log.mockRestore();
  });

  it('refuses the run when the content filter does not allow the text found', async () => {
    const pii = {
      starterPatterns: [],
      customPatterns: [{ id: 'paint', label: 'paint', regex: 'Found in paint' }],
    };
    const { search } = searching();
    const { agent, apply } = setup({
      config: { ...base, filters: { files: { pii: { ...pii, fields: ['content'] } } } },
      search,
    });
    await expect(apply(agent)).rejects.toMatchObject({ name: 'ContentFilterError' });
  });

  it('leaves the text to the sent message with a pinned turn context, except for other agents', async () => {
    const { asked, search } = searching();
    const primary = { id: 'first', instructions: 'Be brief.', additional_instructions: '' };
    const helper = { id: 'helper', instructions: 'Help.', additional_instructions: '' };
    const apply = createResumeContext({
      req: { user, config: base, ...inPrompt },
      primary,
      conversationAgents: new Set([primary]),
      resumedTurnContext: Promise.resolve({
        agent: primary,
        block: 'Anchored.',
        memoryBlock: '',
        memoryTexts: [],
      }),
      mcpManager: {} as MCPManager,
      getRoleByName: jest.fn(),
      getFormattedMemories: jest.fn(),
      getUserMemories: jest.fn(async () => []),
      search,
    });
    await apply(primary);
    expect(asked).toEqual([]);
    expect(JSON.stringify(primary)).not.toContain('Found in');
    await apply(helper);
    expect(helper.additional_instructions).toContain('Found in paint');
  });

  it('uses the pinned turn context for primary and memory-sharing handoff targets without loading live memories', async () => {
    const getFormattedMemories = jest.fn(async () => ({
      withKeys: 'note: live-secret',
      withoutKeys: 'live-secret',
    }));
    const primary: { id: string; instructions: string; additional_instructions?: string } = {
      id: 'first',
      instructions: 'Be brief.',
    };
    const handoff: { id: string; instructions: string; additional_instructions?: string } = {
      id: 'second',
      instructions: 'Helper.',
    };
    const apply = createResumeContext({
      req: {
        user,
        config: {
          ...remembering,
          memory: { agent: { enabled: true, provider: 'openAI', model: 'gpt-4' } },
        },
      },
      primary,
      conversationAgents: new Set([primary, handoff]),
      resumedTurnContext: Promise.resolve({
        agent: primary,
        block: 'Anchored project.\n\nAnchored memory.',
        memoryBlock: 'Anchored memory.',
        memoryTexts: ['Anchored memory.'],
      }),
      mcpManager: {} as MCPManager,
      getRoleByName: jest.fn().mockResolvedValue({ permissions: { MEMORIES: { USE: true } } }),
      getFormattedMemories,
      getUserMemories: jest.fn(async () => []),
    });

    await apply(primary, 'Primary file');
    await apply(handoff, 'Handoff file');

    expect(primary.additional_instructions).toBe(
      'Primary file\n\nAnchored project.\n\nAnchored memory.',
    );
    expect(handoff.additional_instructions).toBe('Handoff file\n\nAnchored memory.');
    expect(getFormattedMemories).not.toHaveBeenCalled();

    /** An isolated subagent (not in conversationAgents) does not receive `<context_update>`
     *  messages, so it keeps live memories on resume rather than the segment's anchor. */
    const subagent: { id: string; instructions: string; additional_instructions?: string } = {
      id: 'isolated-child',
      instructions: 'Child.',
    };
    await apply(subagent);
    expect(subagent.additional_instructions).toContain('live-secret');
    expect(getFormattedMemories).toHaveBeenCalledTimes(1);
  });

  it('enforces memory PII filters against pinned resume memory', async () => {
    const pii = {
      starterPatterns: [],
      customPatterns: [{ id: 'secret', label: 'secret', regex: 'anchored-pii' }],
    };
    const primary = { id: 'first', instructions: 'Be brief.' };
    const apply = createResumeContext({
      req: { user, config: { ...remembering, filters: { memories: { pii } } } },
      primary,
      conversationAgents: new Set([primary]),
      resumedTurnContext: Promise.resolve({
        agent: primary,
        block: 'anchored-pii',
        memoryBlock: 'anchored-pii',
        memoryTexts: ['anchored-pii'],
      }),
      mcpManager: {} as MCPManager,
      getRoleByName: jest.fn().mockResolvedValue({ permissions: { MEMORIES: { USE: true } } }),
      getFormattedMemories: jest.fn(),
      getUserMemories: jest.fn(async () => []),
    });

    await expect(apply(primary)).rejects.toMatchObject({ name: 'ContentFilterError' });
  });

  describe('of a turn whose agent was set to use no memories during the pause', () => {
    const none = { memory_access: MemoryAccess.none };
    const resume = (
      { first, second }: { first?: object; second?: object },
      pin: Partial<TurnContextPin>,
      turn: object = {},
    ) => {
      const primary = { id: 'first', instructions: 'Be brief.', ...first };
      const other = {
        id: 'second',
        instructions: 'Help.',
        memory_access: MemoryAccess.read,
        ...second,
      };
      const apply = createResumeContext({
        req: {
          user,
          ...turn,
          config: {
            ...remembering,
            endpoints: { agents: { promptCache: { stableContext: true } } },
          },
        },
        primary,
        conversationId: 'c1',
        turnContextPin: {
          messageId: null,
          withheld: [],
          anchor: [{ key: 'memory', value: 'Likes green.' }],
          ...pin,
        },
        conversationAgents: [primary, other],
        mcpManager: {} as MCPManager,
        getRoleByName: jest.fn().mockResolvedValue({ permissions: { MEMORIES: { USE: true } } }),
        getFormattedMemories: jest.fn(async () => ({ withKeys: '', withoutKeys: '' })),
        getUserMemories: jest.fn(async () => []),
      });
      return Promise.all([apply(primary), apply(other)]).then(() =>
        JSON.stringify([primary, other]),
      );
    };
    const updated = { hasMemoryUpdates: true, memoryUpdates: ['Likes blue.'] };

    it.each([
      ['the first one', { first: none }],
      ['another one', { second: none }],
    ])('refuses to go on when messages told them any (%s)', async (_which, agents) => {
      await expect(resume(agents, updated)).rejects.toMatchObject({
        code: 'RESUME_MEMORY_ACCESS_REVOKED',
      });
      await expect(resume({}, updated)).resolves.toContain('Likes green.');
    });

    it.each([
      ['the first one', { first: none }],
      ['another one', { second: none }],
    ])('leaves them out of the instructions otherwise (%s)', async (_which, agents) => {
      expect(await resume(agents, {})).not.toContain('Likes green.');
    });

    it('gives an event of an API key none until the owner of the agent chooses', async () => {
      const byKey = asTurn({ reader: 'key' });
      expect(await resume({}, {}, byKey)).not.toContain('Likes green.');
      const first = { memory_access: MemoryAccess.read };
      expect(await resume({ first }, {}, byKey)).toContain('Likes green.');
    });

    it('goes on when that agent never shared the history with them', async () => {
      await expect(resume({ second: none }, { ...updated, keepLiveMemory: true })).resolves.toEqual(
        expect.any(String),
      );
    });
  });

  it('resolves turnContextPin and tracks pendingContextAnchor on target', async () => {
    const anchor = [{ key: 'project', value: 'Pinned project.' }];
    const primary: { id: string; instructions: string; additional_instructions?: string } = {
      id: 'first',
      instructions: 'Be brief.',
    };
    const target: Pick<TurnContextHolder, 'pendingContextAnchor'> = {};
    const apply = createResumeContext({
      req: {
        user,
        config: {
          ...remembering,
          endpoints: { agents: { promptCache: { stableContext: true } } },
        },
      },
      primary,
      conversationId: 'c1',
      turnContextPin: { messageId: null, withheld: ['memory'], anchor },
      conversationAgents: [primary],
      target,
      mcpManager: {} as MCPManager,
      getRoleByName: jest.fn().mockResolvedValue({ permissions: { MEMORIES: { USE: true } } }),
      getFormattedMemories: jest.fn(),
      getUserMemories: jest.fn(async () => []),
    });

    await apply(primary);

    expect(primary.additional_instructions).toContain('Pinned project.');
    expect(target.pendingContextAnchor).toEqual({
      messageId: null,
      conversationId: 'c1',
      anchor,
    });
  });

  it('keeps each agent on its own live memory partition on resume when keepLiveMemory is pinned', async () => {
    const getFormattedMemories = jest.fn(async ({ agentId }: { agentId?: string }) => ({
      withKeys: `note: ${agentId ?? 'shared'}`,
      withoutKeys: `partition-${agentId ?? 'shared'}`,
    }));
    const primary: {
      id: string;
      instructions: string;
      memory_scope: MemoryScope;
      additional_instructions?: string;
    } = {
      id: 'agent-a',
      instructions: 'Primary.',
      memory_scope: MemoryScope.agent,
    };
    const peer: {
      id: string;
      instructions: string;
      memory_scope: MemoryScope;
      additional_instructions?: string;
    } = {
      id: 'agent-b',
      instructions: 'Peer.',
      memory_scope: MemoryScope.agent,
    };
    const apply = createResumeContext({
      req: {
        user,
        config: {
          ...remembering,
          endpoints: { agents: { promptCache: { stableContext: true } } },
          memory: { agent: { enabled: true, provider: 'openAI', model: 'gpt-4' } },
        },
      },
      primary,
      conversationId: 'c1',
      turnContextPin: {
        messageId: null,
        withheld: ['memory'],
        anchor: [{ key: 'project', value: 'Pinned project.' }],
        keepLiveMemory: true,
      },
      conversationAgents: [primary, peer],
      mcpManager: {} as MCPManager,
      getRoleByName: jest.fn().mockResolvedValue({ permissions: { MEMORIES: { USE: true } } }),
      getFormattedMemories,
      getUserMemories: jest.fn(async () => []),
    });

    await apply(primary);
    await apply(peer);

    expect(primary.additional_instructions).toContain('Pinned project.');
    expect(primary.additional_instructions).toContain('partition-agent-a');
    expect(primary.additional_instructions).not.toContain('partition-agent-b');
    expect(peer.additional_instructions).toContain('partition-agent-b');
    expect(peer.additional_instructions).not.toContain('partition-agent-a');
  });
});

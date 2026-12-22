import { EImageOutputType, FileSources, MemoryScope } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { TurnContextHolder } from '../turnContext/prepare';
import type { MCPManager } from '~/mcp/MCPManager';
import { createResumeContext } from './context';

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
const remembering: AppConfig = { ...base, memory: { personalize: true } };

function setup({
  config = remembering,
  use = true,
  ...rest
}: Partial<Input['req']> & { use?: boolean } = {}) {
  const getRoleByName = jest.fn().mockResolvedValue({ permissions: { MEMORIES: { USE: use } } });
  const getFormattedMemories = jest.fn(async () => ({
    withKeys: 'note: green',
    withoutKeys: 'green',
  }));
  const agent = { id: 'first', instructions: ' Be brief. ', additional_instructions: ' ' };
  const apply = createResumeContext({
    req: { user, config, ...rest },
    primary: agent,
    mcpManager: {} as MCPManager,
    getRoleByName,
    getFormattedMemories,
    getUserMemories: jest.fn(async () => []),
  });
  return { agent, apply, getRoleByName, getFormattedMemories };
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

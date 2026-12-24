import type { SubagentResolveContext } from '@librechat/agents';
import type { MCPManager } from '~/mcp/MCPManager';
import { collectLoadedAgents, completeInstructions, prepareLateAgents } from './run';
import { collectReachableAgents } from '../traversal';

interface TestAgent {
  id: string;
  subagentAgentConfigs?: TestAgent[];
  subagentGraphConfigs?: { memberConfigs: TestAgent[] }[];
  lazySubagentConfigs?: TestAgent[];
  resolve?: (context: SubagentResolveContext) => Promise<TestAgent>;
}

const call: SubagentResolveContext = {
  signal: new AbortController().signal,
  parentRunId: 'run',
  descriptor: { type: 'child', configId: 'child', name: 'Child', description: '' },
  executionId: 'execution',
};

/** An agent that is loaded as `agent` once it is called. */
const late = (agent: TestAgent): TestAgent => ({ id: agent.id, resolve: async () => agent });

function setup(
  root: TestAgent,
  prepare = jest.fn(async (_agents: TestAgent[]): Promise<void> => undefined),
) {
  prepareLateAgents([root], { prepared: [root], collect: collectLoadedAgents, prepare });
  return { prepare, ids: () => prepare.mock.calls.map(([agents]) => agents.map(({ id }) => id)) };
}

describe('completeInstructions', () => {
  it('puts the shared text first, then the memories, then the files', async () => {
    const agent = { id: 'a', instructions: 'Be brief.', additional_instructions: 'Own.' };
    const memories = await completeInstructions(agent, 'Files', {
      shared: 'Shared',
      mcpManager: {} as MCPManager,
      readMemories: async () => ({ context: 'Memories', contents: ['green'] }),
    });
    expect(agent).toMatchObject({
      instructions: 'Be brief.',
      additional_instructions: 'Own.\n\nShared\n\nMemories\n\nFiles',
    });
    expect(memories).toEqual(['green']);
  });
});

describe('collectLoadedAgents', () => {
  it('takes each ID once, with subagents and teams but without agents not yet loaded', () => {
    const shared = { id: 'shared' };
    const root: TestAgent = {
      id: 'root',
      subagentAgentConfigs: [shared],
      subagentGraphConfigs: [{ memberConfigs: [{ id: 'member' }, { id: 'shared' }] }],
      lazySubagentConfigs: [late({ id: 'late' })],
    };
    const agents = collectLoadedAgents([root, undefined, root]);
    expect(agents.map(({ id }) => id)).toEqual(['root', 'shared', 'member']);
    expect(agents[1]).toBe(shared);
  });
});

describe('prepareLateAgents', () => {
  it('prepares an agent and its team when it is loaded, before its caller gets it', async () => {
    const child = { id: 'child', subagentGraphConfigs: [{ memberConfigs: [{ id: 'member' }] }] };
    const descriptor = late(child);
    let done = false;
    const { ids } = setup(
      { id: 'root', lazySubagentConfigs: [descriptor] },
      jest.fn(async (_agents: TestAgent[]): Promise<void> => {
        await Promise.resolve();
        done = true;
      }),
    );
    expect(ids()).toEqual([]);
    expect(await descriptor.resolve?.(call)).toBe(child);
    expect(done).toBe(true);
    expect(ids()).toEqual([['child', 'member']]);
  });

  it('prepares an agent once when two calls load it at the same time', async () => {
    const descriptor = late({ id: 'child' });
    const { ids } = setup({ id: 'root', lazySubagentConfigs: [descriptor, descriptor] });
    await Promise.all([descriptor.resolve?.(call), descriptor.resolve?.(call)]);
    expect(ids()).toEqual([['child']]);
  });

  it('leaves agents alone that were complete already', async () => {
    const root: TestAgent = { id: 'root' };
    const descriptor = late(root);
    root.lazySubagentConfigs = [descriptor];
    const { prepare } = setup(root);
    await descriptor.resolve?.(call);
    expect(prepare).not.toHaveBeenCalled();
  });

  it('prepares what a late agent loads in turn', async () => {
    const grandchild = late({ id: 'grandchild' });
    const child = late({ id: 'child', lazySubagentConfigs: [grandchild] });
    const { ids } = setup({ id: 'root', lazySubagentConfigs: [child] });
    await child.resolve?.(call);
    await grandchild.resolve?.(call);
    expect(ids()).toEqual([['child'], ['grandchild']]);
  });

  it('does not hand out an agent that was refused, also when it is called again', async () => {
    const descriptor = late({ id: 'child' });
    const refuse = jest.fn().mockRejectedValue(new Error('refused'));
    setup({ id: 'root', lazySubagentConfigs: [descriptor] }, refuse);
    await expect(descriptor.resolve?.(call)).rejects.toThrow('refused');
    await expect(descriptor.resolve?.(call)).rejects.toThrow('refused');
    expect(refuse).toHaveBeenCalledTimes(1);
  });

  it('lets the caller say which agents come with a loaded one', async () => {
    const child: TestAgent = { id: 'child', lazySubagentConfigs: [late({ id: 'listed' })] };
    const descriptor = late(child);
    const prepare = jest.fn(async (_agents: TestAgent[]) => undefined);
    const root: TestAgent = { id: 'root', lazySubagentConfigs: [descriptor] };
    prepareLateAgents([root], {
      prepared: [],
      collect: collectReachableAgents,
      prepare,
    });
    await descriptor.resolve?.(call);
    expect(prepare.mock.calls[0][0].map(({ id }) => id)).toEqual(['child', 'listed']);
  });
});

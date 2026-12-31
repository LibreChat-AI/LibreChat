import { Constants } from 'librechat-data-provider';
import { Run, executeHooks } from '@librechat/agents';
import type { ToolApprovalGrantBinding, TToolApprovalPolicy } from 'librechat-data-provider';
import type { HookRegistry } from '@librechat/agents';
import { getMCPSignInRunner, registerMCPSignInTools } from '~/mcp/signin';
import { describePluginToolHooks } from '~/agents/hitl/packaged';
import { resolveToolApprovalPolicy } from '~/agents/hitl/policy';
import { canAgentGraphPause } from '~/agents/hitl/admission';
import { bindToolApproval } from '~/tools/approval';
import { createRun } from '~/agents/run';

/** How a run asks about the tools that skills of plugins bring to its agents. */

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { debug: jest.fn(), warn: jest.fn(), error: jest.fn(), info: jest.fn() },
}));

jest.mock('~/agents/checkpointer', () => ({
  getAgentCheckpointer: jest.fn().mockResolvedValue({}),
}));

type RunConfig = { hooks?: HookRegistry; humanInTheLoop?: { enabled: boolean } };

const pluginTools = {
  added: new Map([
    ['web_search', { group: 'web_search', plugin: 'Kit', skills: [{ id: 's', pluginId: 'kit' }] }],
  ]),
  own: [],
};
const kept = new Set<string>();
const toolApprovalStorage = {
  getToolApprovalGrants: jest.fn(async (_scope: object, grants: ToolApprovalGrantBinding[]) =>
    grants.map(({ binding }) => ({ binding, approved: kept.has(binding) })),
  ),
};

let create: jest.SpyInstance;
beforeEach(() => {
  kept.clear();
  toolApprovalStorage.getToolApprovalGrants.mockClear();
  create = jest
    .spyOn(Run, 'create')
    .mockResolvedValue({ processStream: jest.fn().mockResolvedValue(undefined) } as never);
});
afterEach(() => jest.restoreAllMocks());

async function build(toolApproval?: TToolApprovalPolicy, hitlCapable = true, agent: object = {}) {
  await createRun({
    agents: [
      {
        id: 'agent_1',
        provider: 'openAI',
        endpoint: 'openAI',
        model: 'gpt-4o',
        tools: [],
        model_parameters: { model: 'gpt-4o' },
        maxContextTokens: 100_000,
        toolContextMap: {},
        ...agent,
      },
    ],
    signal: new AbortController().signal,
    user: { id: 'ann' },
    conversationId: 'chat',
    appConfig: { endpoints: { agents: { toolApproval } } },
    toolApprovalStorage,
    hitlCapable,
  } as never);
  const run = create.mock.calls[0][0] as RunConfig;
  const decide = async (toolName: string) =>
    run.hooks &&
    executeHooks({
      registry: run.hooks,
      input: {
        hook_event_name: 'PreToolUse',
        runId: 'run-1',
        toolName,
        toolInput: {},
        toolUseId: 'call-1',
        executingAgentId: 'agent_1',
      },
      matchQuery: toolName,
    });
  return { run, decide };
}

it('asks about the tool, and about no other one, where the operator set nothing', async () => {
  /** Lists of an approval that nobody switched on stay off. */
  const { run, decide } = await build({ ask: ['calculator'] }, true, { pluginTools });
  expect(run.humanInTheLoop).toEqual({ enabled: true });
  expect(await decide('web_search')).toMatchObject({ decision: 'ask' });
  expect((await decide('calculator'))?.decision).toBe('allow');
});

it('leaves the last word to the rules of the operator', async () => {
  const denied = await build({ enabled: true, deny: ['web_search'] }, true, { pluginTools });
  expect((await denied.decide('web_search'))?.decision).toBe('deny');
  create.mockClear();
  const allowed = await build({ enabled: true, allow: ['web_search'] }, true, { pluginTools });
  expect((await allowed.decide('web_search'))?.decision).toBe('allow');
});

it('tells the model why where nobody can be asked', async () => {
  const { run, decide } = await build(undefined, false, { pluginTools });
  expect(run.humanInTheLoop).toBeUndefined();
  expect(await decide('web_search')).toMatchObject({
    decision: 'deny',
    reason: expect.stringContaining('The plugin "Kit" brings this tool'),
  });
});

it('knows the server and the sign-in of a tool that a sign-in added during the run', async () => {
  const added = bindToolApproval(
    { name: 'find_mcp_docs', serverName: 'docs' },
    'here',
    undefined,
    undefined,
    undefined,
    'oauth',
  );
  const { toolDefinitions = [] } = registerMCPSignInTools({
    signIns: [
      {
        serverName: 'docs',
        attended: {
          signIn: async () => 'signed_in',
          reload: async () => ({
            toolDefinitions: [added],
            toolRegistry: new Map([[added.name, added]]),
          }),
        },
      },
    ],
    toolDefinitions: [],
    toolRegistry: undefined,
  });
  const all = `${Constants.mcp_all}${Constants.mcp_delimiter}docs`;
  const skills = [{ id: 's', pluginId: 'kit' }];
  const { decide } = await build(undefined, true, {
    toolDefinitions,
    pluginTools: { added: new Map([[all, { group: all, plugin: 'Kit', skills }]]), own: [] },
  });
  await toolDefinitions.map(getMCPSignInRunner).find(Boolean)?.run({ toolCallId: 'call-0' });
  expect(await decide('find_mcp_docs')).toMatchObject({ decision: 'ask' });
  expect(toolApprovalStorage.getToolApprovalGrants).toHaveBeenLastCalledWith(expect.anything(), [
    expect.objectContaining({ serverName: 'docs', authKind: 'oauth' }),
  ]);
});

it('changes nothing for a run without such tools', async () => {
  const { run, decide } = await build();
  expect(run.humanInTheLoop).toBeUndefined();
  expect((await decide('web_search'))?.decision).not.toBe('ask');
  expect(toolApprovalStorage.getToolApprovalGrants).not.toHaveBeenCalled();
});

it('lets the run be prepared for a pause', () => {
  const canPause = (agents: Parameters<typeof describePluginToolHooks>[0]) => {
    const hooks = describePluginToolHooks(agents);
    return canAgentGraphPause({
      policy: resolveToolApprovalPolicy({ pluginTools: hooks.length > 0 }),
      agents: [{ id: 'agent_1', tools: ['web_search'] }],
      resolvedProgrammaticHooks: hooks,
    });
  };
  expect(canPause([{ id: 'agent_1', pluginTools }])).toBe(true);
  expect(canPause([{ id: 'agent_1' }])).toBe(false);
});

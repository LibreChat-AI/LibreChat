import { randomUUID } from 'node:crypto';
import { Run, executeHooks } from '@librechat/agents';
import { tenantStorage } from '@librechat/data-schemas';
import type { AgentInputs, GenericTool, HookRegistry } from '@librechat/agents';
import type { TToolApprovalPolicy } from 'librechat-data-provider';
import { sessionReadAdmission } from '~/agents/sessions/contract';
import { createSessionReadTools } from '~/agents/sessions/tools';
import { resolveToolApprovalPolicy } from '~/agents/hitl/policy';
import { canAgentGraphPause } from '~/agents/hitl/admission';
import { createRun } from '~/agents/run';

/** Which runs may ask their owner about a chat whose agent the owner can no longer use. */

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { debug: jest.fn(), warn: jest.fn(), error: jest.fn(), info: jest.fn() },
}));

jest.mock('~/agents/checkpointer', () => ({
  getAgentCheckpointer: jest.fn().mockResolvedValue({}),
}));

type RunConfig = {
  hooks?: HookRegistry;
  humanInTheLoop?: { enabled: boolean };
  graphConfig: { agents: Array<AgentInputs & { graphTools?: GenericTool[] }> };
};

const userId = '507f1f77bcf86cd799439011';
const agentId = 'agent_1';
const within = <T>(fn: () => Promise<T>) => tenantStorage.run({ userId }, fn);
const locked = {
  session: { conversationId: randomUUID(), agentId: 'agent_gone', title: 'Old chat' },
  title: 'Old chat',
  locked: true,
};
const reader = {
  canReadAgentSessions: async () => true,
  checkSession: async () => locked,
  getReadableSession: async () => null,
};

let create: jest.SpyInstance;
beforeEach(() => {
  create = jest
    .spyOn(Run, 'create')
    .mockResolvedValue({ processStream: jest.fn().mockResolvedValue(undefined) } as never);
});
afterEach(() => jest.restoreAllMocks());

async function build({
  toolApproval,
  agent = {},
  ...options
}: {
  toolApproval?: TToolApprovalPolicy;
  agent?: object;
  approvalCard?: boolean;
  hitlCapable?: boolean;
  isTemporary?: boolean;
}) {
  const config = { endpoints: { agents: { sessionReads: true, toolApproval } } };
  const sessionReads = createSessionReadTools(
    { user: { id: userId, role: 'USER' }, authStrategy: 'jwt', body: {}, config } as never,
    agentId,
    'fixture-key',
    { createSessionReader: () => reader } as never,
  );
  await createRun({
    agents: [
      {
        id: agentId,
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
    streaming: true,
    streamUsage: true,
    appConfig: config,
    sessionReads,
    ...options,
  } as never);
  const run = create.mock.calls[0][0] as RunConfig;
  const tools = run.graphConfig.agents[0].graphTools ?? [];
  const decide = async (toolName: string, toolInput: Record<string, unknown>) =>
    run.hooks &&
    executeHooks({
      registry: run.hooks,
      input: {
        hook_event_name: 'PreToolUse',
        runId: 'run-1',
        toolName,
        toolInput,
        toolUseId: 'call-1',
        executingAgentId: agentId,
      },
      matchQuery: toolName,
    });
  return { run, tools, decide };
}

const input = { operation: 'get_session', conversation_id: locked.session.conversationId };
const chat = { approvalCard: true, hitlCapable: true };

it.each([
  ['no toolApproval block', undefined],
  ['approval of every tool', { enabled: true }],
])('asks about a locked chat with %s', (_label, toolApproval) =>
  within(async () => {
    const { run, tools, decide } = await build({ ...chat, toolApproval });
    expect(run.humanInTheLoop).toEqual({ enabled: true });
    expect(tools.map(({ name }) => name)).toEqual(['inspect', 'list_events']);
    for (const { description } of tools) expect(description).toContain('needs_approval');
    expect(await decide('inspect', input)).toMatchObject({
      decision: 'ask',
      allowedDecisions: ['approve', 'reject'],
      reason: expect.stringContaining('"Old chat"'),
    });
    expect((await decide('inspect', { operation: 'list_sessions' }))?.decision).toBe(
      toolApproval ? 'ask' : 'allow',
    );
    expect((await decide('unrelated', {}))?.decision).toBe(toolApproval ? 'ask' : 'allow');
  }),
);

it.each([
  ['shows no approval card', { approvalCard: false, hitlCapable: true }],
  ['cannot pause', { approvalCard: true, hitlCapable: false }],
  ['has tool approval switched off', { ...chat, toolApproval: { enabled: false } }],
])('keeps a locked chat hidden in a run that %s', (_label, options) =>
  within(async () => {
    const { run, tools, decide } = await build(options);
    expect(run.humanInTheLoop).toBeUndefined();
    expect((await decide('inspect', input))?.decision).not.toBe('ask');
    expect(tools.map(({ name }) => name)).toEqual(['inspect', 'list_events']);
    for (const { description } of tools) expect(description).not.toContain('needs_approval');
    expect(JSON.parse(await tools[0].invoke(input))).toEqual({ error: 'not_available' });
  }),
);

it('changes nothing for a run that is not offered the session reads', () =>
  within(async () => {
    for (const options of [
      { ...chat, isTemporary: true },
      { ...chat, agent: { toolDefinitions: [{ name: 'inspect' }] } },
    ]) {
      create.mockClear();
      const { run, tools } = await build(options);
      expect(tools.some(({ name }) => name === 'list_events')).toBe(false);
      expect(run.humanInTheLoop).toBeUndefined();
    }
  }));

it('admits a run that may pause only where it shows a card and approval is not off', () => {
  const canPause = (approvalCard: boolean, endpoint?: TToolApprovalPolicy) => {
    const reads = sessionReadAdmission({}, approvalCard);
    return canAgentGraphPause({
      policy: resolveToolApprovalPolicy({ endpoint, sessionReads: reads.asks }),
      agents: [],
      hostGeneratedToolNames: reads.toolNames,
      resolvedProgrammaticHooks: reads.hooks,
    });
  };
  expect(canPause(true)).toBe(true);
  expect(canPause(false)).toBe(false);
  expect(canPause(true, { enabled: false })).toBe(false);
  expect(sessionReadAdmission(undefined, true).asks).toBe(false);
  /** Lists the administrator left switched off stay off. */
  expect(resolveToolApprovalPolicy({ endpoint: { ask: ['*'] }, sessionReads: true })).toEqual({
    enabled: true,
    mode: 'bypass',
    ask: [],
  });
});

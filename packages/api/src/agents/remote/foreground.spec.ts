import { Run, Constants, executeHooks } from '@librechat/agents';
import type { CodeApprovalMode } from 'librechat-data-provider';
import type { HookRegistry } from '@librechat/agents';
import type { Request, Response } from 'express';
import type { RemoteAgentServices } from './ports';
import type { RemoteRunParams } from './run';
import {
  getBackgroundResponseWorkerAdmission,
  getBackgroundResponseWorkerRecord,
} from '../responses/worker';
import { createResponseExecutionRuntime } from '../responses/runtime';
import { createRemoteExecutionContext } from '../authority/context';
import { bindToolApproval } from '~/tools/approval';
import { createLiveAnswer } from './live';
import { createRemoteRun } from './run';

jest.mock('~/agents/checkpointer', () => ({
  ...jest.requireActual('~/agents/checkpointer'),
  getAgentCheckpointer: jest.fn().mockResolvedValue({}),
}));

jest.mock('../responses/worker', () => ({
  getBackgroundResponseWorkerAdmission: jest.fn(),
  getBackgroundResponseWorkerRecord: jest.fn(),
}));

type Decision = 'allow' | 'ask' | 'deny';
type RunConfig = { hooks: HookRegistry; humanInTheLoop?: object };
type Protocol = 'chat.completions' | 'responses';

const PROTOCOLS: Protocol[] = ['chat.completions', 'responses'];
const CHAT = 'conversation-1';

const attached = (commandExecution: Decision) => ({
  environmentType: 'attached',
  environmentId: 'laptop',
  codeEnvironmentConfigSchema: {
    permissions: { commandExecution: { allowed: ['allow', 'ask', 'deny'], default: 'ask' } },
  },
  codeEnvironmentSettings: { permissions: { commandExecution } },
});

interface Start {
  protocol?: Protocol;
  background?: boolean;
  machine?: Decision;
  agent?: object;
  /** The stored conversation the request goes on with. */
  conversation?: object;
  agents?: object;
  services?: object;
  options?: RemoteRunParams['options'];
}

let create: jest.SpyInstance;
beforeEach(() => {
  create = jest
    .spyOn(Run, 'create')
    .mockResolvedValue({ processStream: jest.fn().mockResolvedValue(undefined) } as never);
});
afterEach(() => jest.restoreAllMocks());

/** Builds the run of an API request with the real rules; only the SDK's `Run.create` is observed. */
async function start({
  protocol = 'responses',
  background = false,
  machine = 'ask',
  agent,
  conversation,
  agents,
  services,
  options,
}: Start = {}) {
  const principal = { userId: 'person', tenantId: 'tenant' };
  const manager = {
    emitChunk: async () => {},
    setContentParts: () => {},
    releaseContentParts: () => {},
    flushCoalescedStreamBuffers: async () => {},
  };
  const root = {
    id: 'agent_1',
    provider: 'openAI',
    endpoint: 'openAI',
    model: 'gpt-4o',
    tools: [],
    model_parameters: { model: 'gpt-4o' },
    maxContextTokens: 100_000,
    toolContextMap: {},
    toolDefinitions: [{ name: Constants.BASH_TOOL, toolType: 'builtin' }],
    codeExecutionContext: attached(machine),
    ...agent,
  };
  create.mockClear();
  const run = await createRemoteRun(
    {
      runId: 'run-1',
      agent: { id: 'agent_1', provider: 'openAI' },
      principal,
      executionContext: createRemoteExecutionContext({
        principal,
        protocol,
        background,
        keyId: 'key',
      }),
      execution: {
        signal: new AbortController().signal,
        isOver: async () => false,
        live: createLiveAnswer({ manager, runId: 'run-1', createdAt: 1 }),
        continueAnswer: () => {},
        track: (write: unknown) => write,
      },
      runtime: { requestBody: {}, turnStartedAt: 1000 },
      conversationId: CHAT,
      requestBody: { messageId: 'run-1', conversationId: CHAT },
      setup: { primaryConfig: root, runAgents: [root], agentToolContexts: new Map() },
      logPrefix: '[Test]',
      messages: [],
      handlers: {},
      collectedUsage: [],
      settlement: {
        settle: async () => undefined,
        sink: (collect: unknown) => collect,
        handlers: (handlers: unknown) => handlers,
      },
      options,
    } as unknown as RemoteRunParams,
    {
      user: { id: 'person', role: 'USER' },
      keyId: 'key',
      appConfig: { endpoints: { agents } },
      resolvedConversation: conversation && { conversationId: CHAT, ...conversation },
      isGranted: () => false,
      isTemporary: () => false,
      ...services,
    } as unknown as RemoteAgentServices,
  );
  const config = create.mock.calls[0][0] as RunConfig;
  return { run, config };
}

/** What the rules of a run say about a call, and what the SDK then does with it. */
async function decide(
  { hooks, humanInTheLoop }: RunConfig,
  { tool = Constants.BASH_TOOL as string, agent = 'agent_1' } = {},
) {
  const { decision, reason } = await executeHooks({
    registry: hooks,
    input: {
      hook_event_name: 'PreToolUse',
      runId: 'run-1',
      toolName: tool,
      toolInput: { command: 'touch out.txt' },
      toolUseId: 'call-1',
      executingAgentId: agent,
    },
    sessionId: 'run-1',
    matchQuery: tool,
  });
  if (decision === 'ask' && humanInTheLoop) return { outcome: 'waits', reason };
  return { outcome: decision === 'ask' || decision === 'deny' ? 'refused' : 'runs', reason };
}

describe.each(PROTOCOLS)('a %s request', (protocol) => {
  it.each<[CodeApprovalMode | undefined, Decision, string]>([
    ['ask', 'allow', 'refused'],
    [undefined, 'allow', 'runs'],
    ['fullAccess', 'allow', 'runs'],
    ['fullAccess', 'ask', 'refused'],
    ['acceptEdits', 'ask', 'refused'],
    ['fullAccess', 'deny', 'refused'],
  ])(
    'follows the approval choice stored on its conversation: %s on a machine set to %s',
    async (codeApprovalMode, machine, outcome) => {
      const { config } = await start({ protocol, machine, conversation: { codeApprovalMode } });
      expect((await decide(config)).outcome).toBe(outcome);
    },
  );
});

describe('a request that waits for its answer', () => {
  it.each(PROTOCOLS)('tells the model how a %s call could be approved', async (protocol) => {
    const { config } = await start({ protocol });
    expect(config.humanInTheLoop).toBeUndefined();
    expect((await decide(config)).reason).toBe(
      'bash_tool needs approval, and this request cannot wait for one, so it did not run. ' +
        'Go on without it. The Responses API with `background: true` can wait for approval.',
    );
  });

  it.each([
    ['keeps no pause', { agents: { checkpointer: { type: 'memory' } } }],
    ['has a caller without a key', { services: { keyId: undefined } }],
  ])('does not name a way to wait where the server %s', async (_, input) => {
    const { config } = await start(input);
    expect((await decide(config)).reason).not.toContain('background');
  });

  it('leaves a background response as it was, which can wait or is refused whole', async () => {
    const waits = await start({ background: true, options: { hitlCapable: true } });
    expect(waits.config.humanInTheLoop).toEqual({ enabled: true });
    expect((await decide(waits.config)).outcome).toBe('waits');
    expect(waits.run.readRefusals()).toBeUndefined();

    await expect(
      start({ background: true, options: { hitlCapable: false } }),
    ).rejects.toMatchObject({ code: 'BYOM_TOOL_APPROVAL_UNSUPPORTED' });
  });
});

describe('what the person allowed for later calls', () => {
  const TOOL = 'send_mail';
  const keys = {
    'of the owner': {},
    'for its own chats only': { ownChatsOnly: true },
    'of an integration': { binding: { kind: 'other' } },
  };
  const settings = (mode: 'default' | 'bypass') => ({
    checkpointer: { type: 'mongo' },
    toolApproval: { enabled: true, mode, allowAlways: true, agentModes: true },
  });
  const mail = {
    toolDefinitions: [
      bindToolApproval({ name: TOOL, serverName: 'mail' }, 'source', TOOL, 'mail-tool'),
    ],
    codeExecutionContext: undefined,
  };
  const always = { tool_options: { [TOOL]: { approval_mode: 'always', approval_revision: '1' } } };
  const grants = (approved: boolean) => ({
    getToolApprovalGrants: jest.fn(async (_scope: object, asked: { binding: string }[]) =>
      asked.map(({ binding }) => ({ binding, approved, oauthEpoch: null })),
    ),
    rememberToolApprovalGrants: jest.fn(),
  });

  /** The same request of the same key in the background, where it can wait. */
  async function startInBackground(
    key: object,
    input: Start & { agent: object },
    toolApprovals: ReturnType<typeof grants>,
  ) {
    const record = {
      userId: 'person',
      agentId: 'agent_1',
      responseId: 'run-1',
      conversationId: CHAT,
      sourceKeyId: 'key',
    };
    jest.mocked(getBackgroundResponseWorkerRecord).mockReturnValue(record as never);
    jest
      .mocked(getBackgroundResponseWorkerAdmission)
      .mockReturnValue({ record, interactive: true } as never);
    const runtime = createResponseExecutionRuntime(
      {
        body: { model: 'agent_1', input: 'Hello' },
        resolvedConversation: { conversationId: CHAT, ...input.conversation },
        config: { endpoints: { agents: input.agents } },
      } as unknown as Request,
      {} as Response,
      {
        describeFailure: () => 'It failed.',
        getMessage: async () => null,
        jobs: { abortJob: jest.fn(), finishProviderTerminalPersistence: jest.fn() },
        getAgentApiKeyById: async () => key,
        toolApprovalStorage: toolApprovals,
      } as unknown as Parameters<typeof createResponseExecutionRuntime>[2],
    );
    const options = await runtime.graphOptions([{ id: 'agent_1', ...input.agent }] as never);
    return start({ ...input, background: true, options });
  }

  describe.each(Object.entries(keys))('for a key %s', (_, key) => {
    it.each<[string, Pick<Start, 'agent' | 'conversation'>, boolean, boolean]>([
      ['in this chat', { conversation: { toolApprovalAllows: [TOOL] } }, false, true],
      [
        'in another chat',
        { conversation: { conversationId: 'other', toolApprovalAllows: [TOOL] } },
        false,
        false,
      ],
      ['for the agent', { agent: always }, true, true],
      ['for the agent, and withdrew', { agent: always }, false, false],
      ['never', {}, true, false],
    ])('counts as in the background: %s', async (_name, { agent, ...input }, approved, runs) => {
      const toolApprovals = grants(approved);
      const agents = settings(agent ? 'bypass' : 'default');
      const request = { ...input, agents, agent: { ...mail, ...agent } };
      const background = await startInBackground(key, request, toolApprovals);
      const foreground = await start({ ...request, services: { toolApprovals } });

      const call = { tool: TOOL };
      expect((await decide(background.config, call)).outcome).toBe(runs ? 'runs' : 'waits');
      expect((await decide(foreground.config, call)).outcome).toBe(runs ? 'runs' : 'refused');
      expect(toolApprovals.rememberToolApprovalGrants).not.toHaveBeenCalled();
    });
  });
});

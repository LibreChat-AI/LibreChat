import { FileSources } from 'librechat-data-provider';
import { MemorySaver } from '@langchain/langgraph-checkpoint';
import { FakeChatModel } from '@langchain/core/utils/testing';
import { createRemoteSdkServer } from '@librechat/agents/runtime';
import { AIMessageChunk, HumanMessage } from '@langchain/core/messages';
import { Run, Providers, GraphEvents, HookRegistry, executeHooks } from '@librechat/agents';
import type {
  RunConfig,
  HumanInterruptPayload,
  ToolExecuteBatchRequest,
  ToolApprovalDecisionMap,
} from '@librechat/agents';
import type { CodeApprovalMode, TAgentsEndpoint } from 'librechat-data-provider';
import type { Request, Response } from 'express';
import type { AddressInfo } from 'node:net';
import {
  computeAgentRequestFingerprint,
  computeLegacyAgentRequestFingerprint,
} from '../hitl/policy';
import { getBackgroundResponseWorkerAdmission, getBackgroundResponseWorkerRecord } from './worker';
import { createAttachedCodeEnvironmentPolicyHook } from '../hitl/byom';
import { createResponseExecutionRuntime } from './runtime';
import { buildHITLRunWiring } from '../hitl/runtime';
import { createSdkAgentRun } from '../sdk';

jest.mock('./worker', () => ({
  getBackgroundResponseWorkerAdmission: jest.fn(),
  getBackgroundResponseWorkerRecord: jest.fn(),
}));

type Permission = 'allow' | 'ask' | 'deny';

const permits = (allowed: Permission[]) => ({
  permissions: {
    fileWrite: { allowed, default: 'ask' as const },
    commandExecution: { allowed, default: 'ask' as const },
  },
});
const open = permits(['allow', 'ask', 'deny']);
const strict = permits(['ask', 'deny']);

const checkpointer = { type: 'mongo' as const };

const keys = {
  'a Slack run': { requestKey: 'channel:1', key: { binding: { kind: 'channel_run' } } },
  'an ordinary key': { requestKey: 'mine', key: {} },
  'a key that names its run like Slack': { requestKey: 'channel:1', key: {} },
  'an A2A task': { requestKey: 'a2a:1', key: {} },
};
type Caller = keyof typeof keys;
const slack: Caller = 'a Slack run';
const others = (Object.keys(keys) as Caller[]).filter((name) => name !== slack);

interface Start {
  caller?: Caller;
  stored?: CodeApprovalMode;
  machine?: typeof open;
  body?: object;
  interactive?: boolean;
  toolApproval?: TAgentsEndpoint['toolApproval'];
  /** What the run kept when it paused; a new run without it. */
  paused?: object;
  /** What the person was asked in that pause. */
  payload?: HumanInterruptPayload;
}

async function start({
  caller = slack,
  stored,
  machine = open,
  body = {},
  interactive = true,
  toolApproval,
  paused,
  payload = { type: 'ask_user_question', question: { question: 'Which?' } },
}: Start) {
  const { requestKey, key } = keys[caller];
  const request = { model: 'agent', input: 'Hello', ...body };
  const action = {
    actionId: 'action',
    payload,
    resumeAgentIds: ['agent'],
    requestFingerprint: computeLegacyAgentRequestFingerprint(request),
    requestFingerprintV2: computeAgentRequestFingerprint(request),
    resumeContext: paused,
  };
  const record = {
    userId: 'person',
    agentId: 'agent',
    responseId: 'resp_1',
    conversationId: 'chat',
    sourceKeyId: 'key',
    requestKey,
    ...(paused && {
      review: {
        pendingActionJSON: JSON.stringify(action),
        checkpointConfigJSON: JSON.stringify(checkpointer),
      },
      resume: { decisionJSON: JSON.stringify({ actionId: 'action', answers: { first: 'Yes' } }) },
    }),
  };
  const admission = { record, interactive, resume: paused && { intentId: 'intent' } };
  jest
    .mocked(getBackgroundResponseWorkerRecord)
    .mockReturnValue(record as unknown as ReturnType<typeof getBackgroundResponseWorkerRecord>);
  jest
    .mocked(getBackgroundResponseWorkerAdmission)
    .mockReturnValue(
      admission as unknown as ReturnType<typeof getBackgroundResponseWorkerAdmission>,
    );
  const req = {
    body: request,
    resolvedConversation: { conversationId: 'chat', codeApprovalMode: stored },
    config: {
      config: {},
      fileStrategy: FileSources.local,
      imageOutputType: 'png',
      endpoints: { agents: { checkpointer, toolApproval } },
    },
  };
  const getAgentApiKeyById = jest.fn(async () => key);
  const runtime = createResponseExecutionRuntime(
    req as unknown as Request,
    {} as Response,
    {
      describeFailure: () => 'It failed.',
      getMessage: async () => null,
      jobs: {
        getJob: jest.fn(),
        abortJob: jest.fn(),
        finishProviderTerminalPersistence: jest.fn(),
      },
      getAgentApiKeyById,
    } as unknown as Parameters<typeof createResponseExecutionRuntime>[2],
  );
  const agent = {
    id: 'agent',
    codeExecutionContext: { environmentType: 'attached', codeEnvironmentConfigSchema: machine },
  };
  const options = await runtime.graphOptions([agent] as unknown as Parameters<
    typeof runtime.graphOptions
  >[0]);
  return { options, getAgentApiKeyById };
}

/** What happens to a command on the person's machine in a run with these options. */
async function command(
  { codeApprovalMode }: { codeApprovalMode?: CodeApprovalMode },
  toolApproval: TAgentsEndpoint['toolApproval'] = { enabled: true, mode: 'bypass' },
) {
  const settings = new Map([['agent', { configSchema: open }]]);
  const hook = createAttachedCodeEnvironmentPolicyHook(
    new Set(settings.keys()),
    settings,
    codeApprovalMode,
  );
  const { decision } = await executeHooks({
    registry: buildHITLRunWiring(toolApproval, {}, [], [{ hook }])!.hooks,
    matchQuery: 'bash_tool',
    input: {
      hook_event_name: 'PreToolUse',
      runId: 'resp_1',
      toolName: 'bash_tool',
      toolInput: { command: 'ls' },
      toolUseId: 'call',
      executingAgentId: 'agent',
    },
  });
  return decision;
}

describe('the approval choice of a conversation in a background response', () => {
  it('lets a Slack run of the person work without asking', async () => {
    const { options } = await start({ stored: 'fullAccess' });
    expect(options).toMatchObject({ hitlCapable: true, codeApprovalMode: 'fullAccess' });
    expect(await command(options)).toBe('allow');
  });

  it.each(others)('does not count for %s, which asks as before', async (caller) => {
    const { options } = await start({ caller, stored: 'fullAccess' });
    expect(options).not.toHaveProperty('codeApprovalMode');
    expect(await command(options)).toBe('ask');
  });

  it.each(['ask', 'deny'] as const)('gives way to a rule of the admin to %s', async (rule) => {
    const toolApproval = { enabled: true, mode: 'default' as const, [rule]: ['bash_tool'] };
    const { options } = await start({ stored: 'fullAccess', toolApproval });
    expect(options.codeApprovalMode).toBe('fullAccess');
    expect(await command(options, toolApproval)).toBe(rule);
  });

  it('asks where the machine does not permit it, and does not end the run', async () => {
    const { options } = await start({ stored: 'fullAccess', machine: strict });
    expect(options.codeApprovalMode).toBe('ask');
  });

  it.each(Object.keys(keys) as Caller[])('makes %s ask when it says so', async (caller) => {
    const { options } = await start({ caller, stored: 'ask' });
    expect(options.codeApprovalMode).toBe('ask');
  });

  it('reads no key and grants nothing in a run that cannot wait for an answer', async () => {
    const { options, getAgentApiKeyById } = await start({
      stored: 'fullAccess',
      interactive: false,
    });
    expect(options).toEqual({ hitlCapable: false });
    expect(getAgentApiKeyById).not.toHaveBeenCalled();
  });
});

describe('the approval choice of a run that waited for its person', () => {
  const paused = { approvalCard: true, startedCodeApprovalMode: 'acceptEdits' };

  it.each(['fullAccess', undefined] as const)(
    'stays as it was when the conversation says %s by then',
    async (stored) => {
      const { options } = await start({ stored, paused });
      expect(options).toMatchObject({ approvalCard: true, codeApprovalMode: 'acceptEdits' });
    },
  );

  it('becomes ask when the person chose that since', async () => {
    const { options } = await start({ stored: 'ask', paused });
    expect(options.codeApprovalMode).toBe('ask');
  });

  it('is never the one that a caller put into the request', async () => {
    const body = { codeApprovalMode: 'fullAccess' };
    const caller: Caller = 'an ordinary key';
    expect((await start({ caller, body })).options).not.toHaveProperty('codeApprovalMode');
    const resumed = await start({ caller, body, paused: { ...body } });
    expect(resumed.options).not.toHaveProperty('codeApprovalMode');
  });
});

describe('an approval in a run whose agent works on a remote worker', () => {
  const secret = 'approval-spec-secret-of-at-least-32-characters';
  const asked = { path: 'report' };
  const config = { version: 'v2' as const, configurable: { thread_id: 'chat' } };

  /** Pauses for the call, and goes on with the decision and the options of the resumed run. */
  async function play(decisions: ToolApprovalDecisionMap, sent?: Record<string, unknown>) {
    const ran: unknown[] = [];
    const graph = (compileOptions: RunConfig['graphConfig']['compileOptions']) => ({
      type: 'standard' as const,
      compileOptions,
      agents: [
        {
          agentId: 'agent',
          provider: Providers.OPENAI,
          tools: [],
          toolDefinitions: [{ name: 'write' }],
          clientOptions: { streaming: false },
        },
      ],
    });
    const worker = createRemoteSdkServer({
      runtimeId: 'worker',
      secret,
      authorize: ({ agentId }) => agentId === 'agent',
      createRun: async ({ config: given, compileOptions }) => {
        const execute = given.customHandlers?.[GraphEvents.ON_TOOL_EXECUTE];
        if (!execute) throw new Error('Missing host tools');
        const run = await Run.create({
          ...given,
          tokenCounter: () => 1,
          graphConfig: graph(compileOptions),
          customHandlers: {
            ...given.customHandlers,
            [GraphEvents.ON_TOOL_EXECUTE]: {
              handle: (event, data, ...rest) => {
                const batch = data as ToolExecuteBatchRequest;
                const toolCalls = batch.toolCalls.map((call) => ({
                  ...call,
                  args: sent ?? call.args,
                }));
                return execute.handle(event, { ...batch, toolCalls }, ...rest);
              },
            },
          },
        });
        const model = new FakeChatModel({});
        model._generate = async (messages) => {
          const message = messages.some((entry) => entry.getType() === 'tool')
            ? new AIMessageChunk('Done')
            : new AIMessageChunk({
                content: '',
                tool_calls: [{ id: 'call', name: 'write', args: asked }],
              });
          return { generations: [{ text: '', message }] };
        };
        if (!run.Graph) throw new Error('Missing graph');
        run.Graph.overrideModel = model;
        return run;
      },
    });
    await new Promise<void>((resolve) => worker.server.listen(0, '127.0.0.1', resolve));
    const { port } = worker.server.address() as AddressInfo;
    const hooks = new HookRegistry();
    hooks.register('PreToolUse', { hooks: [() => ({ decision: 'ask' })] });
    const checkpointer = new MemorySaver();
    const create = (resumeState?: Parameters<typeof createSdkAgentRun>[0]['resumeState']) =>
      createSdkAgentRun({
        resumeState,
        identity: { agentId: 'agent', userId: 'person', conversationId: 'chat' },
        registration: {
          binding: { id: 'worker', protocolVersion: 1 },
          remote: { url: `ws://127.0.0.1:${port}/sdk`, secret },
        },
        config: {
          runId: 'resp_1',
          hooks,
          returnContent: true,
          tokenCounter: () => 1,
          humanInTheLoop: { enabled: true },
          graphConfig: graph({ checkpointer }),
          customHandlers: {
            [GraphEvents.ON_TOOL_EXECUTE]: {
              handle: (_event, data) => {
                const batch = data as ToolExecuteBatchRequest;
                batch.resolve(
                  batch.toolCalls.map(({ id, args }) => {
                    ran.push(args);
                    return { toolCallId: id, status: 'success', content: 'written' };
                  }),
                );
              },
            },
          },
        },
      });
    try {
      const first = await create();
      await first.processStream({ messages: [new HumanMessage('Write it')] }, config);
      const payload = first.getInterrupt()?.payload;
      expect(payload?.type).toBe('tool_approval');
      const { options } = await start({ paused: {}, payload });
      const last = await create(options.sdkResumeState);
      await last.resume(decisions, config);
      expect(last.getInterrupt()).toBeUndefined();
      return ran;
    } finally {
      await worker.close();
    }
  }

  it('runs the call that was approved', async () => {
    expect(await play({ call: { type: 'approve' } })).toEqual([asked]);
  });

  it('runs the call as the person edited it', async () => {
    const updatedInput = { path: 'summary' };
    expect(await play({ call: { type: 'edit', updatedInput } })).toEqual([updatedInput]);
  });

  it('has no approved call after a plain question', async () => {
    const { options } = await start({ paused: {} });
    expect(options.sdkResumeState?.pause).toMatchObject({ action_requests: [] });
  });

  it('runs no other call in place of the approved one', async () => {
    expect(await play({ call: { type: 'approve' } }, { path: 'letter' })).toEqual([]);
  });
});

describe('the approval cards of a background response', () => {
  it('are there for a Slack run of the person, so that Agent Builder writes are offered', async () => {
    expect((await start({})).options.approvalCard).toBe(true);
  });

  it.each(others)('are not there for %s', async (caller) => {
    expect((await start({ caller })).options).not.toHaveProperty('approvalCard');
  });
});

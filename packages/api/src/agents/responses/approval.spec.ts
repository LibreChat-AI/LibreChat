import { executeHooks } from '@librechat/agents';
import { FileSources } from 'librechat-data-provider';
import type {
  StatefulCodeEnvironment,
  CodeApprovalMode,
  TAgentsEndpoint,
} from 'librechat-data-provider';
import type { Request, Response } from 'express';
import {
  captureCodeExecutionApprovalBinding,
  assertCodeExecutionApprovalBinding,
} from '../execution';
import {
  computeAgentRequestFingerprint,
  computeLegacyAgentRequestFingerprint,
} from '../hitl/policy';
import { getBackgroundResponseWorkerAdmission, getBackgroundResponseWorkerRecord } from './worker';
import { getResumeCheckout, loadRunAudience, withOwnAccessCheck } from '../ownAccess';
import { createAttachedCodeEnvironmentPolicyHook } from '../hitl/byom';
import { resolveAgentCodeExecution } from '../../code/agent';
import { createResponseExecutionRuntime } from './runtime';
import { getRunFailureReason } from '../failures/reason';
import { buildHITLRunWiring } from '../hitl/runtime';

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
}

async function start({
  caller = slack,
  stored,
  machine = open,
  body = {},
  interactive = true,
  toolApproval,
  paused,
}: Start) {
  const { requestKey, key } = keys[caller];
  const request = { model: 'agent', input: 'Hello', ...body };
  const action = {
    actionId: 'action',
    payload: { type: 'ask_user_question', questions: [] },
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

describe('the approval cards of a background response', () => {
  it('are there for a Slack run of the person, so that Agent Builder writes are offered', async () => {
    expect((await start({})).options.approvalCard).toBe(true);
  });

  it.each(others)('are not there for %s', async (caller) => {
    expect((await start({ caller })).options).not.toHaveProperty('approvalCard');
  });
});

describe('resumed private channel checkout tracking', () => {
  const runInputChain = async <T = ReturnType<typeof getResumeCheckout>>({
    audience,
    resumeContext,
    codeExecutionBinding,
    after,
  }: {
    audience?: 'person' | 'everyone';
    resumeContext: Record<string, unknown>;
    codeExecutionBinding?: object;
    /** What the run does next, in the same context. */
    after?: () => T;
  }) => {
    const action = {
      actionId: 'act-1',
      payload: { type: 'ask_user_question', questions: [] },
      resumeContext: { responseParentMessageId: 'parent-1', ...resumeContext },
      ...(codeExecutionBinding ? { codeExecutionBinding } : {}),
    };
    const record = {
      userId: 'person',
      agentId: 'agent',
      responseId: 'resp_1',
      conversationId: 'chat',
      sourceKeyId: 'key',
      requestKey: 'channel:1',
      review: { pendingActionJSON: JSON.stringify(action) },
    };
    jest
      .mocked(getBackgroundResponseWorkerAdmission)
      .mockReturnValue({ record, interactive: true, resume: { intentId: 'i1' } } as never);
    const req = { config: { endpoints: { agents: { checkpointer } } } } as unknown as Request;
    const res = {} as Response;
    const runtime = createResponseExecutionRuntime(req, res, {
      describeFailure: () => 'failed',
      getMessage: async () => null,
      jobs: {
        getJob: jest.fn(),
        abortJob: jest.fn(),
        finishProviderTerminalPersistence: jest.fn(),
      },
    });
    const exec = () => {
      runtime.inputChain({ messages: [], parentMessageId: 'parent-1' });
      return (after ? after() : getResumeCheckout()) as T;
    };
    if (!audience) return exec();
    return new Promise<T>((resolve, reject) =>
      withOwnAccessCheck({ allow: async () => true, findAudience: async () => audience }, () => {
        loadRunAudience()
          .then(() => exec())
          .then(resolve, reject);
      }),
    );
  };

  it.each`
    audience      | recorded      | binding  | mode
    ${'person'}   | ${'person'}   | ${true}  | ${undefined}
    ${'person'}   | ${'legacy'}   | ${true}  | ${'legacy'}
    ${'person'}   | ${undefined}  | ${true}  | ${'legacy'}
    ${'person'}   | ${undefined}  | ${false} | ${'unrecorded'}
    ${'everyone'} | ${'everyone'} | ${true}  | ${undefined}
    ${'everyone'} | ${undefined}  | ${true}  | ${'unrecorded'}
    ${'everyone'} | ${undefined}  | ${false} | ${'unrecorded'}
    ${undefined}  | ${undefined}  | ${true}  | ${undefined}
  `(
    'resumes $audience with recorded checkout $recorded (approved: $binding) as $mode',
    async ({ audience, recorded, binding, mode }) => {
      expect(
        await runInputChain({
          audience,
          resumeContext: recorded ? { channelCheckout: recorded } : {},
          ...(binding && { codeExecutionBinding: { version: 1, targets: [] } }),
        }),
      ).toBe(mode);
    },
  );

  const all: StatefulCodeEnvironment[] = ['conversation', 'user', 'agent-user'];
  const codeUrl = process.env.LIBRECHAT_CODE_BASEURL_STATEFUL;
  beforeAll(() => {
    process.env.LIBRECHAT_CODE_BASEURL_STATEFUL = 'http://code.example';
  });
  afterAll(() => {
    if (codeUrl === undefined) delete process.env.LIBRECHAT_CODE_BASEURL_STATEFUL;
    else process.env.LIBRECHAT_CODE_BASEURL_STATEFUL = codeUrl;
  });
  it.each`
    saved           | audience      | allowed             | outcome
    ${'user'}       | ${'person'}   | ${all}              | ${'approved space'}
    ${'agent-user'} | ${'person'}   | ${all}              | ${'approved space'}
    ${'user'}       | ${'person'}   | ${['conversation']} | ${'update_interrupted'}
    ${'user'}       | ${'everyone'} | ${all}              | ${'update_interrupted'}
  `(
    'ends a run of $audience approved for a $saved space as $outcome (allowed: $allowed)',
    async ({ saved, audience, allowed, outcome }) => {
      const open = (allowedStatefulCodeEnvironments: StatefulCodeEnvironment[]) => ({
        id: 'agent',
        codeExecutionContext: resolveAgentCodeExecution({
          agent: {
            id: 'agent',
            tools: ['execute_code'],
            stateful_code_sessions: true,
            stateful_code_environment: saved,
          },
          codeExecutionAvailable: true,
          statefulSessionsAvailable: true,
          allowedStatefulCodeEnvironments,
          userId: 'person',
          conversationId: 'chat',
        }).context,
      });
      /** What the approval recorded before channel threads had spaces of their own. */
      const binding = captureCodeExecutionApprovalBinding([open(all)])!;
      const after = () => {
        try {
          assertCodeExecutionApprovalBinding(binding, [open(allowed)]);
          return 'approved space';
        } catch (error) {
          return getRunFailureReason(error) ?? (error as Error).name;
        }
      };
      expect(
        await runInputChain({ audience, resumeContext: {}, codeExecutionBinding: binding, after }),
      ).toBe(outcome);
    },
  );
});

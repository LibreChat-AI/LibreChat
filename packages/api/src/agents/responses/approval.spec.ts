import { executeHooks } from '@librechat/agents';
import { FileSources } from 'librechat-data-provider';
import type { CodeApprovalMode, TAgentsEndpoint } from 'librechat-data-provider';
import type { Request, Response } from 'express';
import {
  computeAgentRequestFingerprint,
  computeLegacyAgentRequestFingerprint,
} from '../hitl/policy';
import { getBackgroundResponseWorkerAdmission, getBackgroundResponseWorkerRecord } from './worker';
import { createAttachedCodeEnvironmentPolicyHook } from '../hitl/byom';
import { createResponseExecutionRuntime } from './runtime';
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

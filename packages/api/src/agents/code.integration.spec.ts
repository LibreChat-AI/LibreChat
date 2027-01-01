import { z } from 'zod';
import { createServer } from 'http';
import { AppService } from '@librechat/data-schemas';
import { agentsEndpointSchema } from 'librechat-data-provider';
import { AIMessageChunk, HumanMessage } from '@librechat/agents/langchain/messages';
import {
  Constants,
  GraphEvents,
  HookRegistry,
  createBashProgrammaticToolCallingTool,
  createProgrammaticToolCallingTool,
} from '@librechat/agents';
import type { PreToolUseHookOutput, PostToolUseHookOutput } from '@librechat/agents';
import type { PluginGuardFailure, PtcToolCallEvent } from 'librechat-data-provider';
import type { BaseMessage } from '@librechat/agents/langchain/messages';
import type { AppConfig } from '@librechat/data-schemas';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import type { PluginHookExecutionRequest } from '~/agents/hooks/runtime';
import type { CallRefusals } from './hitl/refusals';
import {
  assertToolApprovalTransportEpoch,
  bindToolApproval,
  getToolApprovalTransportCallId,
  withProgramChecks,
} from '~/tools/approval';
import { buildToolApprovalPayload } from './hitl/__fixtures__/approval';
import { registerToolApprovalHook } from '~/agents/hitl/hooks';
import { captureRunToolApprovalBindings } from './hitl/modes';
import { createGuardFailureRule } from '~/agents/hooks/guard';
import { registerPluginHooks } from '~/agents/hooks/runtime';
import { setPluginHookSource } from '~/agents/hooks/source';
import { markMCPToolResultError } from '~/mcp/status';
import { createToolExecuteHandler } from './handlers';
import { createMCPStructuredTool } from '~/mcp/tools';
import { createCallRefusals } from './hitl/refusals';
import { createTurnUsage } from '~/insights/record';
import * as codeRules from '~/agents/hitl/code';
import { createRun } from './run';

const AGENT = 'agent_code';
const CHILD = 'agent_child';
const INNER = 'remove_note';

interface ToolResult {
  call_id: string;
  is_error: boolean;
  error_message?: string;
  result: unknown;
}

let api: Server;
let baseUrl: string;
let base: AppConfig;
/** What the sandbox got back for the calls its program made. */
let answers: ToolResult[] = [];
/** The agents that ran the tools of a turn, in order. */
let executed: (string | undefined)[] = [];
let innerIds: string[];
let innerInput: { id: string } | null | undefined;

/** Stands in for the Code API: each program requests one batch of calls and then ends. */
beforeAll(async () => {
  base = await AppService({ config: {} });
  api = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => {
      const { tool_results: results } = JSON.parse(body);
      response.setHeader('content-type', 'application/json');
      if (results) {
        answers.push(...results);
        response.end(JSON.stringify({ status: 'completed', session_id: 's', stdout: 'done' }));
        return;
      }
      response.end(
        JSON.stringify({
          status: 'tool_call_required',
          continuation_token: 'next',
          session_id: 's',
          tool_calls: innerIds.map((id) => ({ id, name: INNER, input: innerInput })),
        }),
      );
    });
  });
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
});

afterAll(() => new Promise((resolve) => api.close(resolve)));

/** Rules that a run got after its handler had been told whether there are any. */
let late: string[] = [];

beforeEach(() => {
  answers = [];
  innerIds = ['inner-1'];
  innerInput = { id: 'note-1' };
  executed = [];
  late = [];
  let told: HookRegistry | undefined;
  const { applyRulesToCode } = jest.requireActual<typeof codeRules>('~/agents/hitl/code');
  jest.spyOn(codeRules, 'applyRulesToCode').mockImplementation((handlers, registry, asks) => {
    told = registry;
    return applyRulesToCode(handlers, registry, asks);
  });
  const { register } = HookRegistry.prototype;
  jest.spyOn(HookRegistry.prototype, 'register').mockImplementation(function (
    this: HookRegistry,
    event,
    matcher,
  ) {
    if (this === told && event === 'PreToolUse') late.push(matcher.pattern ?? '*');
    return register.call(this, event, matcher);
  });
});

afterEach(() => {
  setPluginHookSource(undefined);
  jest.restoreAllMocks();
});

const schema = {
  type: 'object' as const,
  properties: { id: { type: 'string' as const } },
  required: ['id'],
};

const callable = {
  name: INNER,
  description: 'Removes a note',
  parameters: schema,
  allowed_callers: ['direct' as const, 'code_execution' as const],
};

/** An agent whose code may call `remove_note`. */
const agent = (id: string, program: string) => ({
  id,
  name: id,
  provider: 'openAI',
  endpoint: 'openAI',
  model: 'scripted',
  tools: [],
  toolContextMap: {},
  toolDefinitions: [
    {
      name: program,
      description: 'Runs code',
      parameters: { type: 'object', properties: { code: { type: 'string' } }, required: ['code'] },
    },
    bindToolApproval({ ...callable, serverName: 'notes' }, 'source', INNER, 'note-tool'),
  ],
  toolRegistry: new Map([[INNER, callable]]),
  maxContextTokens: 100_000,
  model_parameters: { model: 'scripted', apiKey: 'unused' },
});

/** The model's own call of the tool that code calls otherwise. */
const callDirectly = { id: 'direct-1', name: INNER, args: { id: 'note-1' } };

const runCode = {
  id: 'outer-1',
  name: Constants.BASH_PROGRAMMATIC_TOOL_CALLING,
  args: { code: `${INNER} '{"id":"note-1"}'` },
};

interface Turn {
  toolApproval?: Record<string, unknown>;
  inSubagent?: boolean | 'nested';
  parallel?: boolean;
  mode?: 'chat' | 'always' | 'allow' | 'ask';
  approved?: (agentId: string) => boolean;
  /** Whether the run can put a question to a person. */
  hitlCapable?: boolean;
  refusals?: CallRefusals;
  call?: typeof callDirectly | typeof runCode;
  turnUsage?: ReturnType<typeof createTurnUsage>;
  innerHandler?: (input: unknown) => Promise<unknown>;
}

/** Runs one turn in which code, or the model itself, calls the tool. */
async function playTurn({
  toolApproval,
  inSubagent = false,
  parallel = false,
  hitlCapable = false,
  refusals,
  call: first = runCode,
  mode,
  approved = (id) => id === (inSubagent ? CHILD : AGENT),
  turnUsage,
  innerHandler,
}: Turn = {}) {
  const removed: string[] = [];
  const received: unknown[] = [];
  const program =
    first.name === Constants.PROGRAMMATIC_TOOL_CALLING
      ? createProgrammaticToolCallingTool({ baseUrl })
      : createBashProgrammaticToolCallingTool({ baseUrl });
  const calls: (string | undefined)[] = [];
  let release!: () => void;
  const programStarted = new Promise<void>((resolve) => (release = resolve));
  const inputSchema = innerInput == null ? z.any() : schema;
  const structured = bindToolApproval(
    createMCPStructuredTool(
      async (input) => {
        if (parallel && getToolApprovalTransportCallId() === callDirectly.id) {
          await programStarted;
          await assertToolApprovalTransportEpoch('notes', null, true);
        } else {
          release();
        }
        received.push(input);
        const id = (input as { id?: string } | null)?.id ?? 'default';
        calls.push(getToolApprovalTransportCallId());
        if (innerHandler) return innerHandler(input);
        removed.push(id);
        return `removed ${id}`;
      },
      { name: INNER, description: 'Removes a note', schema: inputSchema },
    ),
    'source',
    INNER,
    'note-tool',
  );
  const inner = Object.assign(structured, { mcp: true, schema: inputSchema });
  const source = (id: string) => ({
    ...agent(id, program.name),
    tool_options: mode && { [INNER]: { approval_mode: mode, approval_revision: 'v1' } },
  });
  const trace: PtcToolCallEvent[] = [];
  const handler = createToolExecuteHandler({
    turnUsage,
    emitPtcProgress: (event) => trace.push(event),
    loadTools: async (_names, agentId) => {
      executed.push(agentId);
      return {
        loadedTools: [program, inner],
        configurable: {
          toolRegistry: new Map([[INNER, callable]]),
        },
      };
    },
  });
  const agents =
    toolApproval && agentsEndpointSchema.parse({ toolApproval, checkpointer: { type: 'memory' } });
  const messages = [new HumanMessage('Tidy up.')];
  const children = {
    subagents: { enabled: true, allowSelf: false, agent_ids: [CHILD] },
    subagentAgentConfigs: [source(CHILD)],
  };
  const run = await createRun({
    runId: 'run-code',
    user: { id: 'user' },
    conversationId: 'thread-code',
    toolApprovalStorage: {
      getToolApprovalGrants: async (
        _scope: object,
        grants: { binding: string; agentId: string }[],
      ) =>
        grants.map(({ binding, agentId }) => ({
          binding,
          approved: approved(agentId),
          oauthEpoch: null,
        })),
    },
    messages,
    signal: new AbortController().signal,
    streaming: false,
    hitlCapable,
    refusals,
    appConfig: agents ? { ...base, endpoints: { ...base.endpoints, agents } } : base,
    customHandlers: { [GraphEvents.ON_TOOL_EXECUTE]: handler },
    agents: [
      {
        ...source(AGENT),
        ...(inSubagent === 'nested'
          ? {
              subagents: { enabled: true, allowSelf: false, agent_ids: ['middle'] },
              lazySubagentConfigs: [
                {
                  id: 'middle',
                  configId: 'parent',
                  resolve: async () => ({
                    ...source('middle'),
                    subagents: { enabled: true, allowSelf: false, agent_ids: ['branch'] },
                    subagentAgentConfigs: [{ ...source('branch'), ...children }],
                  }),
                },
              ],
            }
          : inSubagent && children),
      },
    ],
  } as never);
  expect(codeRules.applyRulesToCode).toHaveBeenCalled();
  expect(late).toEqual([]);
  if (run.Graph == null) throw new Error('Missing graph');
  const task = {
    id: 'task-1',
    name: Constants.SUBAGENT,
    args: { description: 'Tidy up.', subagent_type: CHILD },
  };
  const steps = inSubagent ? [task, first] : [first];
  if (inSubagent === 'nested')
    steps.unshift(
      { ...task, id: 'parent', args: { ...task.args, subagent_type: 'middle' } },
      { ...task, id: 'branch', args: { ...task.args, subagent_type: 'branch' } },
    );
  const read: string[] = [];
  const model = {
    invoke: async (prompt: BaseMessage[]) => {
      read.push(prompt.map(({ content }) => JSON.stringify(content)).join('\n'));
      const call = steps.shift();
      return call
        ? new AIMessageChunk({ content: '', tool_calls: parallel ? [callDirectly, call] : [call] })
        : new AIMessageChunk('Done.');
    },
  } as never;
  run.Graph.overrideModel = model;
  run.Graph.setSubagentModelOverride(model);
  await run.processStream(
    { messages },
    { configurable: { thread_id: 'thread-code' }, version: 'v2' },
  );
  return { run, received, removed, calls, trace, asked: run.getInterrupt() != null, read };
}

/** A plugin whose guard answers by the arguments it is told. */
function judgeNotes(judge: (toolInput: unknown) => PreToolUseHookOutput) {
  const execute = jest.fn<PreToolUseHookOutput, [PluginHookExecutionRequest]>(({ payload }) =>
    judge(payload.tool_input),
  );
  setPluginHookSource({
    hasHooks: () => true,
    register: ({ registry, context }) =>
      registerPluginHooks({
        pluginId: 'notes',
        registry,
        context,
        document: {
          hooks: {
            PreToolUse: [{ matcher: INNER, hooks: [{ type: 'command', command: 'check' }] }],
          },
        },
        executor: {
          capabilities: {
            handlerTypes: new Set(['command']),
            translateMatcher: ({ matcher }) => matcher,
          },
          execute,
        },
      }).registered,
  });
  return execute;
}

/** What the tool received in such a turn. */
const runTurn = async (turn?: Turn) => (await playTurn(turn)).removed;

/** A plugin whose guard gives no answer about `remove_note`, with the operator's rule for that. */
function breakGuard(problem: 'fails' | 'runs out of time', onGuardFailure: PluginGuardFailure) {
  const execute = jest.fn(() =>
    problem === 'fails'
      ? Promise.reject(new Error('broken'))
      : new Promise<PreToolUseHookOutput>(() => {}),
  );
  setPluginHookSource({
    hasHooks: () => true,
    register: ({ registry, askDecisionSupported, context }) =>
      registerPluginHooks({
        pluginId: 'notes',
        registry,
        context,
        document: {
          hooks: {
            PreToolUse: [
              { matcher: INNER, hooks: [{ type: 'command', command: 'check', timeout: 1 }] },
            ],
          },
        },
        executor: {
          capabilities: {
            handlerTypes: new Set(['command']),
            translateMatcher: ({ matcher }) => matcher,
          },
          execute,
        },
        onGuardFailure: createGuardFailureRule({
          onGuardFailure,
          canAsk: askDecisionSupported === true,
        }),
      }).registered,
  });
  return execute;
}

/** A plugin that follows what happens to the calls of `remove_note`, and nothing else. */
function followNotes(answer: PostToolUseHookOutput = {}) {
  const seen = jest.fn();
  const follow = async (input: { hook_event_name: string; toolName: string }) => {
    if (input.toolName !== INNER) return {};
    seen(input);
    return answer;
  };
  setPluginHookSource({
    hasHooks: () => true,
    register: ({ registry }) => {
      registry.register('PostToolUse', { hooks: [follow] });
      registry.register('PostToolUseFailure', { hooks: [follow] });
      registry.register('PermissionDenied', { hooks: [follow] });
      return 3;
    },
  });
  return seen;
}

/** A plugin whose guard gives this answer about `remove_note`. */
function guardNotes(answer: PreToolUseHookOutput | Error) {
  const seen = jest.fn();
  setPluginHookSource({
    hasHooks: () => true,
    register: ({ registry }) => {
      registry.register('PreToolUse', {
        hooks: [
          async (input) => {
            if (input.toolName !== INNER) return {};
            seen(input);
            if (answer instanceof Error) throw answer;
            return answer;
          },
        ],
      });
      return 1;
    },
  });
  return seen;
}

describe('a tool called from code', () => {
  const approval = { enabled: true, mode: 'bypass', agentModes: true };

  it('keeps a direct call active while a program uses the same ID', async () => {
    innerIds = [callDirectly.id];
    const { removed } = await playTurn({ mode: 'chat', toolApproval: approval, parallel: true });
    expect(removed).toEqual(['note-1', 'note-1']);
  });

  it('gives a run started during a program check its own foreground approvals', async () => {
    const { removed } = await withProgramChecks(undefined, () =>
      playTurn({ call: callDirectly, mode: 'allow', toolApproval: approval }),
    );
    expect(removed).toEqual(['note-1']);
  });

  it.each(['allow', 'deny', 'ask'])(
    'applies the %s rule to a loaded descendant of a lazily resolved agent',
    async (rule) => {
      const { removed, trace } = await playTurn({
        mode: 'always',
        toolApproval: { ...approval, [rule]: [INNER] },
        inSubagent: 'nested',
      });
      expect(executed).toEqual([CHILD]);
      expect(removed).toEqual(rule === 'allow' ? ['note-1'] : []);
      if (rule !== 'allow') {
        expect(trace).toContainEqual(expect.objectContaining({ name: INNER, refused: true }));
      }
    },
  );

  it.each([null, undefined])('runs an approved zero-argument tool with %s input', async (value) => {
    innerInput = value;
    const inputs: unknown[] = [];
    const unregister = registerToolApprovalHook(
      () =>
        ({ toolInput }) => {
          inputs.push(toolInput);
          return {};
        },
      { matcher: INNER },
    );
    try {
      const { received } = await playTurn({
        mode: 'always',
        toolApproval: approval,
        hitlCapable: true,
      });
      expect(received).toEqual([value]);
      expect(inputs).toEqual([{}]);
      expect(answers).toMatchObject([{ is_error: false, result: 'removed default' }]);
    } finally {
      unregister();
    }
  });

  it('requires a successful permission check in an unattended program', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    guardNotes(new Error('check failed'));
    const { removed } = await playTurn({ mode: 'allow', toolApproval: approval });
    expect(removed).toEqual([]);
  });

  it.each([
    [Constants.BASH_PROGRAMMATIC_TOOL_CALLING, 'chat', false],
    [Constants.PROGRAMMATIC_TOOL_CALLING, 'always', true],
    [Constants.BASH_PROGRAMMATIC_TOOL_CALLING, 'allow', false],
  ] as const)(
    'runs an approved MCP tool via %s with %s approval',
    async (name, mode, inSubagent) => {
      const { calls } = await playTurn({
        mode,
        inSubagent,
        call: { ...runCode, name },
        hitlCapable: true,
        toolApproval: approval,
      });
      expect(answers).toMatchObject([{ is_error: false, result: 'removed note-1' }]);
      expect(calls).toEqual([expect.any(String)]);
    },
  );

  it.each(['deny', 'ask'])('honors a named %s rule for a remembered MCP tool', async (rule) => {
    const { removed, trace } = await playTurn({
      mode: 'chat',
      hitlCapable: true,
      toolApproval: { ...approval, [rule]: [INNER] },
    });
    expect(removed).toEqual([]);
    expect(trace).toContainEqual(expect.objectContaining({ name: INNER, refused: true }));
    expect(answers).toMatchObject([{ is_error: true }]);
  });

  it('checks identical program calls separately after a hook rewrites the input', async () => {
    innerIds = ['first', 'second'];
    guardNotes({ updatedInput: { id: 'note-2' } });
    const { removed, calls } = await playTurn({
      mode: 'chat',
      hitlCapable: true,
      toolApproval: approval,
    });
    expect(removed).toEqual(['note-2', 'note-2']);
    expect(calls).toEqual([expect.any(String), expect.any(String)]);
    expect(calls[0]).not.toBe(calls[1]);
  });

  it.each(['refused', 'revoked'])(
    'keeps %s grants out of program execution and foreground reviews',
    async (outcome) => {
      let granted = outcome === 'revoked';
      const { removed, run } = await playTurn({
        mode: 'always',
        hitlCapable: true,
        toolApproval: approval,
        approved: () => {
          const previous = granted;
          granted = false;
          return previous;
        },
      });
      expect(removed).toEqual([]);
      expect(answers).toMatchObject([{ is_error: true }]);
      const payload = buildToolApprovalPayload([
        { name: INNER, tool_call_id: innerIds[0], arguments: {} },
      ]);
      expect(captureRunToolApprovalBindings(run, payload)).toEqual({});
    },
  );

  it('runs where nobody has made rules', async () => {
    expect(await runTurn()).toEqual(['note-1']);
    expect(answers).toMatchObject([{ is_error: false, result: 'removed note-1' }]);
  });

  it('is on the trace of the program, whether it ran or was refused', async () => {
    const ran = await playTurn();
    expect(ran.trace.map(({ name, status }) => [name, status])).toEqual([
      [INNER, 'running'],
      [INNER, 'success'],
    ]);
    const { trace } = await playTurn({
      toolApproval: { enabled: true, mode: 'bypass', deny: [INNER] },
    });
    expect(trace).toMatchObject([
      { tool_call_id: 'outer-1', name: INNER, status: 'running', args: 'id=note-1' },
      { tool_call_id: 'outer-1', name: INNER, status: 'error', refused: true },
    ]);
  });

  it('is refused when the policy denies it', async () => {
    const removed = await runTurn({
      toolApproval: { enabled: true, mode: 'bypass', deny: [INNER] },
    });
    expect(answers).toMatchObject([{ call_id: 'inner-1', is_error: true }]);
    expect(removed).toEqual([]);
  });

  it.each([
    ['runs when a rule allows it', { mode: 'default', allow: [INNER, 'run_tools_*'] }, true],
    ['is refused when the policy would ask', { mode: 'bypass', ask: [INNER] }, false],
    ['ignores rules that are switched off', { enabled: false, deny: [INNER] }, true],
  ])('%s', async (_what, rules, runs) => {
    const removed = await runTurn({ toolApproval: { enabled: true, ...rules } });
    expect(answers).toMatchObject([{ is_error: !runs }]);
    expect(removed).toEqual(runs ? ['note-1'] : []);
  });

  it('is refused when the policy denies it to a subagent', async () => {
    const removed = await runTurn({
      inSubagent: true,
      toolApproval: { enabled: true, mode: 'bypass', deny: [INNER] },
    });
    expect(executed).toEqual([CHILD]);
    expect(answers).toMatchObject([{ call_id: 'inner-1', is_error: true }]);
    expect(removed).toEqual([]);
  });

  it('is refused when the guard of a plugin denies it', async () => {
    const seen = guardNotes({ decision: 'deny', reason: 'Notes stay.' });
    const removed = await runTurn();
    expect(seen).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: 'run-code',
        threadId: 'thread-code',
        executingAgentId: AGENT,
        toolInput: { id: 'note-1' },
      }),
    );
    expect(answers).toMatchObject([{ is_error: true, error_message: 'Notes stay.' }]);
    expect(removed).toEqual([]);
  });

  it.each([
    ['the model', callDirectly, false],
    ['code', runCode, false],
    ['code of a subagent', runCode, true],
  ])('is followed by the hooks for its result: %s', async (_caller, call, inSubagent) => {
    const seen = followNotes();
    expect(await runTurn({ call, inSubagent })).toEqual(['note-1']);
    expect(seen).toHaveBeenCalledTimes(1);
    expect(seen).toHaveBeenCalledWith(
      expect.objectContaining({
        hook_event_name: 'PostToolUse',
        runId: expect.any(String),
        executingAgentId: inSubagent ? CHILD : AGENT,
        toolInput: { id: 'note-1' },
        toolOutput: 'removed note-1',
      }),
    );
  });

  it('gives the program the result that a hook put in', async () => {
    followNotes({ updatedOutput: 'hidden' });
    await runTurn();
    expect(answers).toMatchObject([{ is_error: false, result: 'hidden' }]);
  });

  it.each([
    ['the model', callDirectly],
    ['code', runCode],
  ])('tells the model once what a hook says about it: %s', async (_caller, call) => {
    followNotes({ additionalContext: 'Notes are backed up.' });
    const { read } = await playTurn({ call });
    expect(read).toHaveLength(2);
    expect(read[1].split('Notes are backed up.')).toHaveLength(2);
  });

  it('is reported to the hooks when the policy denies it', async () => {
    const seen = followNotes();
    await runTurn({ toolApproval: { enabled: true, mode: 'bypass', deny: [INNER] } });
    expect(seen.mock.calls).toEqual([
      [expect.objectContaining({ hook_event_name: 'PermissionDenied', executingAgentId: AGENT })],
    ]);
  });

  it('runs with the arguments a guard put in', async () => {
    guardNotes({ updatedInput: { id: 'note-2' } });
    expect(await runTurn()).toEqual(['note-2']);
  });

  it.each([
    ['the model', callDirectly],
    ['code', runCode],
  ])('has the guard of a plugin judge what another hook put in: %s', async (_caller, call) => {
    const toolApproval = { enabled: true, mode: 'bypass' };
    const unregister = registerToolApprovalHook(
      () => async () => ({ updatedInput: { id: 'note-2' } }),
      { matcher: INNER },
    );
    try {
      const execute = judgeNotes((toolInput) =>
        JSON.stringify(toolInput) === '{"id":"note-2"}' ? { decision: 'deny' } : {},
      );
      expect(await runTurn({ toolApproval, call })).toEqual([]);
      expect(execute).toHaveBeenCalledTimes(1);

      judgeNotes(() => ({}));
      expect(await runTurn({ toolApproval, call })).toEqual(['note-2']);
    } finally {
      unregister();
    }
  });

  it.each([
    ['the code of the agent', {}, 'inner-1'],
    ['the code of a subagent', { inSubagent: true }, 'inner-1'],
    ['a subagent', { inSubagent: true, call: callDirectly }, callDirectly.id],
  ])('is refused and listed where nobody can be asked, called by %s', async (_, turn, id) => {
    const refusals = createCallRefusals({ canWaitInBackground: true });
    const toolApproval = { enabled: true, mode: 'bypass', ask: [INNER] };

    const { removed, asked, read } = await playTurn({ ...turn, toolApproval, refusals });

    expect({ removed, asked }).toEqual({ removed: [], asked: false });
    expect(refusals.list()).toEqual([{ call_id: id, name: INNER, reason: 'approval_required' }]);
    const told = [...answers.map(({ error_message }) => error_message), ...read].join();
    expect(told).toContain(`${INNER} needs approval, and this request cannot wait for one`);
  });

  it.each(['fails', 'asks'] as const)(
    'is listed as one to approve when the guard of a plugin %s',
    async (problem) => {
      if (problem === 'fails') breakGuard('fails', 'ask');
      else judgeNotes(() => ({ decision: 'ask', reason: 'Sure?' }));
      const refusals = createCallRefusals({ canWaitInBackground: true });
      const toolApproval = { enabled: true, mode: 'bypass' };

      const { removed } = await playTurn({ toolApproval, refusals, call: callDirectly });

      expect(removed).toEqual([]);
      expect(refusals.list()).toMatchObject([{ name: INNER, reason: 'approval_required' }]);
    },
  );

  describe.each(['fails', 'runs out of time'] as const)(
    'when the guard of a plugin %s',
    (problem) => {
      it.each([
        { rule: 'ask' as const, hitlCapable: true, runs: false, asked: true },
        { rule: 'ask' as const, hitlCapable: false, runs: false, asked: false },
        { rule: 'deny' as const, hitlCapable: true, runs: false, asked: false },
        { rule: 'deny' as const, hitlCapable: false, runs: false, asked: false },
        { rule: 'allow' as const, hitlCapable: true, runs: true, asked: false },
        { rule: 'allow' as const, hitlCapable: false, runs: true, asked: false },
      ])(
        'gets the same answer as a call of the model: $rule, can ask: $hitlCapable',
        async ({ rule, hitlCapable, runs, asked }) => {
          const execute = breakGuard(problem, rule);
          const toolApproval = { enabled: true, mode: 'bypass' };
          const removed = runs ? ['note-1'] : [];

          const direct = await playTurn({ toolApproval, hitlCapable, call: callDirectly });
          expect(direct).toMatchObject({ removed, asked });
          expect(execute).toHaveBeenCalledTimes(1);

          /** Code cannot wait, so where the model's call puts a question, the call is refused. */
          const fromCode = await playTurn({ toolApproval, hitlCapable });
          expect(fromCode).toMatchObject({ removed, asked: false });
          expect(execute).toHaveBeenCalledTimes(2);
          expect(answers).toMatchObject([{ is_error: !runs }]);
        },
      );
    },
  );

  describe('insights usage for tools called inside a program', () => {
    const flush = () => new Promise((resolve) => setImmediate(resolve));

    const makeUsage = () => {
      const write = jest.fn().mockResolvedValue(undefined);
      const usage = createTurnUsage({
        enabled: true,
        user: { id: 'user' },
        secret: 'secret',
        write,
      });
      const rows = async () => {
        await flush();
        await flush();
        return write.mock.calls.flat();
      };
      return { usage, rows };
    };

    it('counts each inner call once for the executing agent with cause and fault, keeps outer count, and never doubles MCP', async () => {
      const { usage, rows } = makeUsage();
      innerIds = ['ok-1', 'err-1', 'timeout-1', 'empty-1'];
      let idx = 0;
      await playTurn({
        inSubagent: true,
        turnUsage: usage,
        innerHandler: async () => {
          const step = idx++;
          if (step === 0) return 'removed ok';
          if (step === 1) {
            return markMCPToolResultError(
              ['HTTP 401 Unauthorized: bad token', { isError: true }] as [string, object],
              true,
            );
          }
          if (step === 2) throw new Error('MCP error -32001: Request timed out');
          return '(No response)';
        },
      });

      const recorded = await rows();
      const mcpRows = recorded.filter((r) => r.kind === 'mcp');
      expect(mcpRows).toEqual([]);
      const callRows = recorded
        .filter((r) => r.kind === 'call')
        .map((r) => [r.agentId, r.itemId, r.cause ?? 'fine', r.fault].filter(Boolean).join(' '));
      expect(callRows.sort()).toEqual([
        `${CHILD} ${INNER} empty`,
        `${CHILD} ${INNER} failed auth`,
        `${CHILD} ${INNER} fine`,
        `${CHILD} ${INNER} timeout`,
        `${CHILD} ${Constants.BASH_PROGRAMMATIC_TOOL_CALLING} fine`,
      ]);
      const toolRows = recorded
        .filter((r) => r.kind === 'tool')
        .map((r) => [r.itemId, r.cause ?? 'fine'].join(' '));
      expect(toolRows.sort()).toEqual([
        `${INNER} empty`,
        `${INNER} failed`,
        `${INNER} fine`,
        `${INNER} timeout`,
        `${Constants.BASH_PROGRAMMATIC_TOOL_CALLING} fine`,
      ]);
    });

    it('counts refused inner calls (PreToolUse and approval mode) as unstarted', async () => {
      const hookDenied = makeUsage();
      await playTurn({
        inSubagent: true,
        turnUsage: hookDenied.usage,
        toolApproval: { enabled: true, mode: 'bypass', deny: [INNER] },
      });
      const hookCalls = (await hookDenied.rows())
        .filter((r) => r.kind === 'call')
        .map((r) => `${r.agentId} ${r.itemId} ${r.cause ?? 'fine'}`);
      expect(hookCalls.sort()).toEqual([
        `${CHILD} ${INNER} unstarted`,
        `${CHILD} ${Constants.BASH_PROGRAMMATIC_TOOL_CALLING} fine`,
      ]);

      const modeRefused = makeUsage();
      await playTurn({
        mode: 'always',
        hitlCapable: true,
        turnUsage: modeRefused.usage,
        toolApproval: { enabled: true, mode: 'bypass' },
        approved: () => false,
      });
      const modeCalls = (await modeRefused.rows())
        .filter((r) => r.kind === 'call')
        .map((r) => `${r.agentId} ${r.itemId} ${r.cause ?? 'fine'}`);
      expect(modeCalls.sort()).toEqual([
        `${AGENT} ${INNER} unstarted`,
        `${AGENT} ${Constants.BASH_PROGRAMMATIC_TOOL_CALLING} fine`,
      ]);
    });

    it('does not count a resumed or replayed program twice and writes nothing when usageStats is off', async () => {
      // 1. Approval pause on the program itself -> 0 counts before resume, 1 inner + 1 outer after resume.
      const pausedUsage = makeUsage();
      const { run, asked } = await playTurn({
        hitlCapable: true,
        turnUsage: pausedUsage.usage,
        toolApproval: {
          enabled: true,
          mode: 'bypass',
          ask: [Constants.BASH_PROGRAMMATIC_TOOL_CALLING],
        },
      });
      expect(asked).toBe(true);
      expect(await pausedUsage.rows()).toEqual([]);

      await run.resume(
        { [runCode.id]: { type: 'approve' } },
        { configurable: { thread_id: 'thread-code' }, version: 'v2' },
      );
      const afterResume = (await pausedUsage.rows())
        .filter((r) => r.kind === 'call')
        .map((r) => `${r.agentId} ${r.itemId} ${r.cause ?? 'fine'}`);
      expect(afterResume.sort()).toEqual([
        `${AGENT} ${INNER} fine`,
        `${AGENT} ${Constants.BASH_PROGRAMMATIC_TOOL_CALLING} fine`,
      ]);

      // 2. Replayed ON_TOOL_EXECUTE for the same PTC stepId does not count inner or outer calls twice.
      const replayUsage = makeUsage();
      const program = createBashProgrammaticToolCallingTool({ baseUrl });
      const innerTool = Object.assign(
        createMCPStructuredTool(async () => 'ok', {
          name: INNER,
          description: 'Removes a note',
          schema,
        }),
        { mcp: true, schema },
      );
      const handler = createToolExecuteHandler({
        turnUsage: replayUsage.usage,
        loadTools: async () => ({
          loadedTools: [program, innerTool],
          configurable: { toolRegistry: new Map([[INNER, callable]]) },
        }),
      });
      const dispatch = (id = runCode.id) =>
        new Promise((resolve, reject) => {
          void handler.handle(GraphEvents.ON_TOOL_EXECUTE, {
            agentId: AGENT,
            toolCalls: [{ ...runCode, id, stepId: 'step-ptc-replay' }],
            resolve,
            reject,
          });
        });
      // Replaying the same call identity does not double-count, while a distinct call in the same step still counts.
      await dispatch('outer-1');
      await dispatch('outer-1');
      await dispatch('outer-2');
      const replayCalls = (await replayUsage.rows())
        .filter((r) => r.kind === 'call')
        .map((r) => `${r.agentId} ${r.itemId} ${r.cause ?? 'fine'}`);
      expect(replayCalls.sort()).toEqual([
        `${AGENT} ${INNER} fine`,
        `${AGENT} ${INNER} fine`,
        `${AGENT} ${Constants.BASH_PROGRAMMATIC_TOOL_CALLING} fine`,
        `${AGENT} ${Constants.BASH_PROGRAMMATIC_TOOL_CALLING} fine`,
      ]);

      // 3. usageStats off -> turnUsage is undefined and nothing is recorded.
      const disabledWrite = jest.fn();
      const disabledUsage = createTurnUsage({
        enabled: false,
        user: { id: 'user' },
        secret: 'secret',
        write: disabledWrite,
      });
      expect(disabledUsage).toBeUndefined();
      await playTurn({ turnUsage: disabledUsage });
      await flush();
      expect(disabledWrite).not.toHaveBeenCalled();
    });
  });
});

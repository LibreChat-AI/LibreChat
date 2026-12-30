import { createServer } from 'http';
import { AppService } from '@librechat/data-schemas';
import { tool } from '@librechat/agents/langchain/tools';
import { agentsEndpointSchema } from 'librechat-data-provider';
import { AIMessageChunk, HumanMessage } from '@librechat/agents/langchain/messages';
import {
  Constants,
  GraphEvents,
  HookRegistry,
  createBashProgrammaticToolCallingTool,
} from '@librechat/agents';
import type { PreToolUseHookOutput, PostToolUseHookOutput } from '@librechat/agents';
import type { PluginGuardFailure, PtcToolCallEvent } from 'librechat-data-provider';
import type { BaseMessage } from '@librechat/agents/langchain/messages';
import type { AppConfig } from '@librechat/data-schemas';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import type { PluginHookExecutionRequest } from '~/agents/hooks/runtime';
import { registerToolApprovalHook } from '~/agents/hitl/hooks';
import { createGuardFailureRule } from '~/agents/hooks/guard';
import { registerPluginHooks } from '~/agents/hooks/runtime';
import { setPluginHookSource } from '~/agents/hooks/source';
import { createToolExecuteHandler } from './handlers';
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

/** Stands in for the Code API: every program calls one tool and then ends. */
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
          tool_calls: [{ id: 'inner-1', name: INNER, input: { id: 'note-1' } }],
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
const agent = (id: string) => ({
  id,
  name: id,
  provider: 'openAI',
  endpoint: 'openAI',
  model: 'scripted',
  tools: [],
  toolContextMap: {},
  toolDefinitions: [
    {
      name: Constants.BASH_PROGRAMMATIC_TOOL_CALLING,
      description: 'Runs code',
      parameters: { type: 'object', properties: { code: { type: 'string' } }, required: ['code'] },
    },
    callable,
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
  inSubagent?: boolean;
  /** Whether the run can put a question to a person. */
  hitlCapable?: boolean;
  call?: typeof callDirectly | typeof runCode;
}

/** Runs one turn in which code, or the model itself, calls the tool. */
async function playTurn({
  toolApproval,
  inSubagent = false,
  hitlCapable = false,
  call: first = runCode,
}: Turn = {}) {
  const removed: string[] = [];
  const inner = tool(
    async ({ id }: { id: string }) => {
      removed.push(id);
      return `removed ${id}`;
    },
    { name: INNER, description: 'Removes a note', schema },
  );
  const trace: PtcToolCallEvent[] = [];
  const handler = createToolExecuteHandler({
    emitPtcProgress: (event) => trace.push(event),
    loadTools: async (_names, agentId) => {
      executed.push(agentId);
      return {
        loadedTools: [createBashProgrammaticToolCallingTool({ baseUrl }), inner],
        configurable: {
          toolRegistry: new Map([[INNER, callable]]),
        },
      };
    },
  });
  const agents =
    toolApproval && agentsEndpointSchema.parse({ toolApproval, checkpointer: { type: 'memory' } });
  const messages = [new HumanMessage('Tidy up.')];
  const run = await createRun({
    runId: 'run-code',
    messages,
    signal: new AbortController().signal,
    streaming: false,
    hitlCapable,
    appConfig: agents ? { ...base, endpoints: { ...base.endpoints, agents } } : base,
    customHandlers: { [GraphEvents.ON_TOOL_EXECUTE]: handler },
    agents: [
      {
        ...agent(AGENT),
        ...(inSubagent && {
          subagents: { enabled: true, allowSelf: false, agent_ids: [CHILD] },
          subagentAgentConfigs: [agent(CHILD)],
        }),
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
  const read: string[] = [];
  const model = {
    invoke: async (prompt: BaseMessage[]) => {
      read.push(prompt.map(({ content }) => JSON.stringify(content)).join('\n'));
      const call = steps.shift();
      return call
        ? new AIMessageChunk({ content: '', tool_calls: [call] })
        : new AIMessageChunk('Done.');
    },
  } as never;
  run.Graph.overrideModel = model;
  run.Graph.setSubagentModelOverride(model);
  await run.processStream(
    { messages },
    { configurable: { thread_id: 'thread-code' }, version: 'v2' },
  );
  return { removed, trace, asked: run.getInterrupt() != null, read };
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
function guardNotes(answer: PreToolUseHookOutput) {
  const seen = jest.fn();
  setPluginHookSource({
    hasHooks: () => true,
    register: ({ registry }) => {
      registry.register('PreToolUse', {
        hooks: [
          async (input) => {
            if (input.toolName !== INNER) return {};
            seen(input);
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
});

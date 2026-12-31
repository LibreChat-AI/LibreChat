import axios from 'axios';
import { Constants, GraphEvents, createToolSearch } from '@librechat/agents';
import { StepEvents, ContentTypes, UNKNOWN_TOOL } from 'librechat-data-provider';
import type {
  EventHandler,
  ToolCallRequest,
  ToolExecuteResult,
  ToolExecuteBatchRequest,
} from '@librechat/agents';
import type { ToolRating, TMessageContentParts } from 'librechat-data-provider';
import type { SkillHost, ToolExecuteOptions } from '~/agents/handlers';
import type { ToolRater } from '~/agents/rating/rater';
import { createMemoryTool, createDeleteMemoryTool } from '~/agents/memory';
import { createAttachedWorkspaceBashTool } from '~/code/command';
import { SteerToolInterrupt } from '~/agents/steering/tools';
import { createToolExecuteHandler } from '~/agents/handlers';
import { WorkspaceToolHttpError } from '~/code/workspace';
import { outboundRequestBudget } from '~/utils/timeouts';
import { describeActionFailure } from '~/actions/save';
import { reportCauses, settleSubagent } from './tools';
import { createBatchLoader } from '~/agents/batch';
import { stampToolRating } from './rating';
import { createTurnUsage } from './record';

const later = () => new Promise((resolve) => setImmediate(resolve));

function recorder(isResume = false, write = jest.fn().mockResolvedValue(undefined)) {
  const usage = createTurnUsage({
    enabled: true,
    isResume,
    user: { id: 'user-1' },
    secret: 'key',
    write,
  });
  /** What was stored, as one line for each write: the name, its uses and its cause. */
  const stored = async () => {
    await later();
    await later();
    return write.mock.calls
      .flat()
      .filter(({ kind }) => kind !== 'call')
      .map(({ itemId, uses = 1, cause = 'fine' }) => [itemId, uses, cause].join(' '));
  };
  /** The same for the counts of each agent: the agent, the tool, its uses and what went wrong. */
  const calls = async () => {
    await later();
    await later();
    return write.mock.calls
      .flat()
      .filter(({ kind }) => kind === 'call')
      .map(({ agentId = '-', itemId, uses = 1, cause = 'fine', fault }) =>
        [agentId, itemId, uses, cause, fault].filter((part) => part != null).join(' '),
      );
  };
  return { usage, write, stored, calls };
}

type Invoke = (args: unknown, config: { signal?: AbortSignal }) => Promise<object>;

function handlerFor(
  usage: ToolExecuteOptions['turnUsage'],
  tools: Record<string, Invoke | object>,
  options: Partial<ToolExecuteOptions> &
    SkillHost & { configurable?: Record<string, unknown> } = {},
) {
  const { configurable, ...rest } = options;
  const loadedTools = Object.entries(tools).map(([name, tool]) =>
    typeof tool === 'function' ? { name, invoke: tool } : tool,
  );
  return createToolExecuteHandler({
    loadTools: async () => ({ loadedTools: loadedTools as never[], configurable }),
    turnUsage: usage,
    ...rest,
  });
}

function run(
  handler: EventHandler,
  calls: ({ name: string } & Partial<ToolCallRequest>)[],
  request: Partial<ToolExecuteBatchRequest> = {},
): Promise<ToolExecuteResult[]> {
  return new Promise((resolve, reject) => {
    const toolCalls = calls.map((call, index) => ({ id: 'call-' + index, args: {}, ...call }));
    void handler.handle(GraphEvents.ON_TOOL_EXECUTE, { toolCalls, resolve, reject, ...request });
  });
}

const rejects = (error: Error) => async () => {
  throw error;
};
const returns =
  (content: unknown, rest: object = {}) =>
  async () => ({ content, ...rest });

describe('how a tool call ended', () => {
  it.each<[string, Invoke, string]>([
    ['text', returns('Found it'), 'fine'],
    ['an error', rejects(new Error('No such ticket')), 'failed'],
    ['an answer marked as an error', returns('No such ticket', { status: 'error' }), 'failed'],
    ['a time limit in words', rejects(new Error('Request timed out')), 'timeout'],
    ['a socket time limit', rejects(new Error('connect ETIMEDOUT')), 'timeout'],
    ['an HTTP time limit', rejects(new Error('timeout of 5000ms exceeded')), 'timeout'],
    ['no text', returns(''), 'empty'],
    ['an empty list', returns('[]'), 'empty'],
    ['empty text parts', returns([{ type: 'text', text: ' ' }]), 'empty'],
    ['an image part', returns([{ type: 'image_url', image_url: {} }]), 'fine'],
    ['no text but a file', returns('', { artifact: { files: [1] } }), 'fine'],
    ['a normal text about a time limit', returns('The job timed out yesterday'), 'fine'],
  ])('%s', async (_name, invoke, cause) => {
    const { usage, stored } = recorder();
    await run(handlerFor(usage, { lookup: invoke }), [{ name: 'lookup' }]);
    expect(await stored()).toEqual(['lookup 1 ' + cause]);
  });

  it('names a search of ours that found nothing, but not the same words from another tool', async () => {
    const { usage, stored } = recorder();
    const text = 'No results found or errors occurred while searching the files.';
    const tools = { file_search: returns(text), lookup: returns(text) };
    await run(handlerFor(usage, tools), [{ name: 'file_search' }, { name: 'lookup' }]);
    expect((await stored()).sort()).toEqual(['file_search 1 empty', 'lookup 1 fine']);
  });

  it.each([
    ['web_search', 'Search failed: No key', 'failed'],
    ['web_search', 'Search failed: Request timed out', 'timeout'],
    ['web_search', '', 'empty'],
    ['web_search', '=== Web Results, Turn 0 ===', 'fine'],
    ['tool_search', 'Tool search failed: Bad pattern', 'failed'],
    ['lookup', 'Search failed: No key', 'fine'],
    ['toString', 'Search failed: No key', 'fine'],
  ])('reads the answer of %s: "%s"', async (name, content, cause) => {
    const { usage, stored } = recorder();
    const artifact = { [name]: { organic: [] } };
    await run(handlerFor(usage, { [name]: returns(content, { artifact }) }), [{ name }]);
    expect(await stored()).toEqual([`${name} 1 ${cause}`]);
  });

  it('reads what the tool search really answers', async () => {
    const { usage, stored } = recorder();
    const tool = createToolSearch({
      mode: 'local',
      toolRegistry: new Map([
        ['send_mail', { name: 'send_mail', description: 'Sends an e-mail', defer_loading: true }],
      ]),
    });
    const handler = handlerFor(usage, { [tool.name]: tool });
    await run(handler, [{ name: tool.name, args: { query: 'zzqx' } }]);
    await run(handler, [{ name: tool.name, args: { query: 'send mail' } }]);
    expect(await stored()).toEqual(['tool_search 1 empty', 'tool_search 1 fine']);
  });

  it('stores a made-up tool name as unknown', async () => {
    const { usage, stored, write } = recorder();
    await run(handlerFor(usage, { lookup: returns('x') }), [{ name: 'secret words' }]);
    expect(await stored()).toEqual([UNKNOWN_TOOL + ' 1 unstarted']);
    expect(JSON.stringify(write.mock.calls)).not.toContain('secret words');
  });

  describe('when tools do not load', () => {
    const contexts = new Map([
      ['agent', { toolRegistry: new Map([['find_ticket_mcp_Tracker', { name: 'find' }]]) }],
    ]);
    const loading = (load: Parameters<typeof createBatchLoader>[0]['load']) =>
      createBatchLoader({
        load,
        contexts,
        getContext: () => contexts.get('agent')!,
        getFileSession: () => undefined,
        enrich: ({ result }) => result,
      });
    const calls = [{ name: 'find_ticket_mcp_Tracker' }, { name: 'secret_words_mcp_Tracker' }];

    it('names the tools the agent was given when loading fails', async () => {
      const { usage, stored, write } = recorder();
      const loadTools = loading(() => Promise.reject(new Error('Tracker is down')));
      const results = await run(handlerFor(usage, {}, { loadTools }), calls);
      expect(results.map((result) => result.status)).toEqual(['error', 'error']);
      const line = ' 1 unstarted';
      expect(await stored()).toEqual([calls[0].name + line, UNKNOWN_TOOL + line]);
      expect(JSON.stringify(write.mock.calls)).not.toContain('secret_words');
    });

    it('names a tool whose server is missing from what was loaded', async () => {
      const { usage, stored } = recorder();
      const loadTools = loading(async () => ({ loadedTools: [] }));
      await run(handlerFor(usage, {}, { loadTools }), calls);
      const line = ' 1 unstarted';
      expect((await stored()).sort()).toEqual([UNKNOWN_TOOL + line, calls[0].name + line].sort());
    });
  });

  it('stores no output, argument or message', async () => {
    const { usage, stored, write } = recorder();
    const tools = {
      lookup: returns('private-output'),
      broken: rejects(new Error('private-error')),
    };
    await run(handlerFor(usage, tools), [
      { name: 'lookup', args: { q: 'private-args' } },
      { name: 'broken', args: { q: 'private-args' } },
    ]);
    expect(await stored()).toHaveLength(2);
    expect(JSON.stringify(write.mock.calls)).not.toContain('private');
  });

  it('counts a call for its agent too, in the same write', async () => {
    const { usage, write, calls } = recorder();
    const tools = { lookup: returns('Found it'), send: rejects(new Error('Unauthorized')) };
    const handler = handlerFor(usage, tools);
    const batch = [{ name: 'lookup' }];
    await run(handler, batch, { agentId: 'agent_support' });
    expect(await calls()).toEqual(['agent_support lookup 1 fine']);
    expect(write).toHaveBeenCalledTimes(1);
    // A second member of a graph has the same agent, and a chat without a saved agent has none.
    await run(handler, [{ name: 'send' }], { agentId: 'agent_support____1' });
    await run(handler, [{ name: 'made up' }], { agentId: 'openAI__a-model___Ann' });
    expect((await calls()).slice(1)).toEqual([
      'agent_support send 1 failed auth',
      `- ${UNKNOWN_TOOL} 1 unstarted`,
    ]);
    expect(JSON.stringify(write.mock.calls)).not.toMatch(/a-model|made up|Unauthorized/);
  });

  it('stores nothing of an error it does not know', async () => {
    const { usage, write, calls } = recorder();
    const error = new Error('private-text for ann@example.com in /home/ann/private.txt');
    await run(
      handlerFor(usage, { lookup: rejects(error) }),
      [{ name: 'lookup', args: { q: 'private-args' } }],
      { agentId: 'agent_support' },
    );
    expect(await calls()).toEqual(['agent_support lookup 1 failed other']);
    const [, call] = write.mock.calls[0];
    expect(call).toEqual({
      at: expect.any(Date),
      kind: 'call',
      agentId: 'agent_support',
      itemId: 'lookup',
      cause: 'failed',
      fault: 'other',
      failed: false,
      userId: 'user-1',
      secret: 'key',
      tenantId: undefined,
      retentionDays: undefined,
    });
  });

  it('gives a call stopped by the user no cause', async () => {
    const { usage, stored } = recorder();
    const stop = new AbortController();
    const invoke: Invoke = async () => {
      stop.abort();
      throw new DOMException('This operation was aborted', 'AbortError');
    };
    await run(handlerFor(usage, { lookup: invoke }, { runSignal: stop.signal }), [
      { name: 'lookup' },
    ]);
    expect(await stored()).toEqual(['lookup 1 fine']);
  });

  it('keeps the cause of a real failure in the same moment as a stop', async () => {
    const { usage, stored } = recorder();
    const stop = new AbortController();
    const fail = (error: Error) => async () => {
      stop.abort();
      throw error;
    };
    const tools = {
      lookup: fail(new Error('Permission denied')),
      command: fail(new WorkspaceToolHttpError('timeout')),
      answer: returns('No such ticket', { status: 'error' }),
    };
    const calls = Object.keys(tools).map((name) => ({ name }));
    await run(handlerFor(usage, tools, { runSignal: stop.signal }), calls);
    expect(await stored()).toEqual(
      expect.arrayContaining(['lookup 1 failed', 'command 1 timeout', 'answer 1 failed']),
    );
  });

  it('reads a failure in the ordinary text of the memory tools', async () => {
    const { usage, stored } = recorder();
    const setMemory = jest
      .fn()
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValue({ ok: false });
    const deleteMemory = jest.fn().mockRejectedValue(new Error('Database unavailable'));
    const memory = {
      set_memory: createMemoryTool({ userId: 'user-1', setMemory }),
      delete_memory: createDeleteMemoryTool({ userId: 'user-1', deleteMemory }),
    };
    const handler = handlerFor(usage, memory);
    const args = { key: 'city', value: 'Lisbon' };
    await run(handler, [{ name: 'set_memory', args }]);
    await run(handler, [{ name: 'set_memory', args }]);
    await run(handler, [{ name: 'delete_memory', args }]);
    expect(await stored()).toEqual([
      'set_memory 1 fine',
      'set_memory 1 failed',
      'delete_memory 1 failed',
    ]);
  });

  it('does not wait for a slow write, and a failing one changes nothing', async () => {
    const slow = recorder(
      false,
      jest.fn(() => new Promise<undefined>(() => undefined)),
    );
    const failing = recorder(false, jest.fn().mockRejectedValue(new Error('database is down')));
    for (const { usage, write } of [slow, failing]) {
      const [result] = await run(handlerFor(usage, { lookup: returns('Found it') }), [
        { name: 'lookup' },
      ]);
      expect(result).toMatchObject({ status: 'success', content: 'Found it' });
      expect(write).not.toHaveBeenCalled();
      await later();
      await later();
      expect(write).toHaveBeenCalledTimes(1);
    }
  });
});

describe('attached commands', () => {
  const base = {
    protocolVersion: 1,
    operation: 'execute_command',
    workspaceId: 'root',
    exitCode: 0,
    stdout: '',
    stderr: '',
    truncated: false,
    timedOut: false,
  };

  it.each<[string, object, string]>([
    ['ran to the end without output', {}, 'fine'],
    ['ended with another code', { exitCode: 1 }, 'exit'],
    ['ended by a signal', { exitCode: null, signal: 'SIGTERM' }, 'exit'],
    ['ran too long', { exitCode: null, signal: 'SIGKILL', timedOut: true }, 'timeout'],
    [
      'ran out of memory',
      { exitCode: null, signal: 'SIGKILL', resources: { oomKilled: true } },
      'failed',
    ],
  ])('%s', async (_name, result, cause) => {
    const { usage, stored } = recorder();
    const tool = createAttachedWorkspaceBashTool({
      baseUrl: 'https://code.example/v1',
      authHeaders: () => ({}),
      workspaceId: 'root',
      fetchImpl: async () => new Response(JSON.stringify({ ...base, ...result })),
    });
    await run(handlerFor(usage, { [tool.name]: tool }), [
      { name: tool.name, args: { command: 'npm test' } },
    ]);
    expect(await stored()).toEqual([tool.name + ' 1 ' + cause]);
  });

  it.each([
    [new WorkspaceToolHttpError('timeout'), 'timeout'],
    [new WorkspaceToolHttpError('insufficient_time'), 'unstarted'],
    [new WorkspaceToolHttpError('rejected', 409, '{"code":"WORKER_OFFLINE"}'), 'unstarted'],
    [new WorkspaceToolHttpError('rejected', 409, '{"code":"EDIT_CONFLICT"}'), 'failed'],
    [new WorkspaceToolHttpError('failed'), 'failed'],
  ])('reads the typed error of a workspace: %s', async (error, cause) => {
    const { usage, stored } = recorder();
    await run(handlerFor(usage, { lookup: rejects(error) }), [{ name: 'lookup' }]);
    expect(await stored()).toEqual(['lookup 1 ' + cause]);
  });
});

describe('background calls', () => {
  const configurable = (conversationId: string) => ({
    req: { user: { id: 'user-1' }, body: { conversationId } },
    backgroundToolNames: ['lookup'],
  });
  const call = { name: 'lookup', args: { run_in_background: true } };

  it.each<[string, Invoke, string[]]>([
    ['finished', returns('Found it'), ['lookup 1 fine']],
    ['failed', rejects(new Error('No such ticket')), ['lookup 1 fine', 'lookup 0 failed']],
    ['found nothing', returns(''), ['lookup 1 fine', 'lookup 0 empty']],
  ])('counts one that %s once', async (name, invoke, expected) => {
    const { usage, stored } = recorder();
    const handler = handlerFor(usage, { lookup: invoke });
    const request = { configurable: configurable(name), metadata: { thread_id: name } };
    await run(handler, [call], request);
    await later();
    // A replay of the same call returns the running task instead of a second one.
    await run(handler, [call], request);
    expect(await stored()).toEqual(expected);
  });

  it('counts one that finds no free place as not started', async () => {
    const { usage, stored } = recorder();
    const finish: (() => void)[] = [];
    const lookup = () =>
      new Promise<object>((resolve) => finish.push(() => resolve({ content: 'Found it' })));
    const handler = handlerFor(usage, { lookup });
    const request = { configurable: configurable('full'), metadata: { thread_id: 'full' } };
    let places = -1;
    while (finish.length > places) {
      places = finish.length;
      await run(handler, [{ ...call, id: 'full-' + places }], request);
      await later();
    }
    finish.forEach((end) => end());
    expect(places).toBeGreaterThan(0);
    const started = Array.from({ length: places }, () => 'lookup 1 fine');
    expect(await stored()).toEqual([...started, 'lookup 1 unstarted']);
  });
});

describe('subagent calls', () => {
  const completed = (output: string, name: string = Constants.SUBAGENT) => ({
    result: { tool_call: { name, output } },
  });

  it.each<[string, string, string[]]>([
    ['an answer', 'The report is ready.', ['subagent 1 fine']],
    ['a dispatch', '{"status":"running","task_id":"1"}', ['subagent 1 fine']],
    ['a refused dispatch', '{"status":"rejected","reason":"full"}', ['subagent 1 unstarted']],
    ['an unknown type', 'Error: Unknown subagent type "x".', ['subagent 1 unstarted']],
    ['a failure', 'Subagent error: Provider unavailable', ['subagent 1 failed']],
    ['a time limit', 'Subagent error: Request timed out', ['subagent 1 timeout']],
    ['no answer', 'Task completed', ['subagent 1 empty']],
    ['a declined call', 'Blocked: The user said no', []],
  ])('%s', async (_name, output, expected) => {
    const { usage, stored } = recorder();
    const execute = handlerFor(usage, {});
    const step = jest.fn();
    const update = jest.fn();
    const handlers = reportCauses(
      {
        [GraphEvents.ON_RUN_STEP_COMPLETED]: { handle: step },
        [GraphEvents.ON_SUBAGENT_UPDATE]: { handle: update },
      },
      execute,
    )!;
    const event = completed(output);
    await handlers[GraphEvents.ON_RUN_STEP_COMPLETED].handle('x', event as never);
    await handlers[GraphEvents.ON_RUN_STEP_COMPLETED].handle('x', completed('', 'other') as never);
    // The same call made by a subagent is seen in its progress.
    const nested = { phase: 'run_step_completed', data: event };
    await handlers[GraphEvents.ON_SUBAGENT_UPDATE].handle('x', nested as never);
    expect(await stored()).toEqual([...expected, ...expected]);
    expect(step).toHaveBeenCalledTimes(2);
    expect(update).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['Subagent error: This operation was aborted', 'fine'],
    ['Subagent error: Interrupted by a user message', 'fine'],
    ['Subagent error: Provider unavailable', 'failed'],
  ])('counts "%s" in a stopped run as %s', async (output, expected) => {
    const { usage, stored } = recorder();
    const handlers = reportCauses(
      { [GraphEvents.ON_RUN_STEP_COMPLETED]: { handle: jest.fn() } },
      handlerFor(usage, {}),
      AbortSignal.abort(new SteerToolInterrupt()),
    )!;
    const event = completed(output);
    await handlers[GraphEvents.ON_RUN_STEP_COMPLETED].handle('x', event as never);
    expect(await stored()).toEqual(['subagent 1 ' + expected]);
  });

  it('adds only the cause when a background one ends', async () => {
    const { usage, stored } = recorder();
    const signal = new AbortController().signal;
    const fails = () => Promise.reject(new Error('Provider unavailable'));
    settleSubagent(usage, Promise.resolve({ content: 'Done' }), { signal, started: () => true });
    settleSubagent(usage, fails(), { signal, started: () => true });
    settleSubagent(usage, fails(), { signal, started: () => false });
    settleSubagent(usage, fails(), { signal: AbortSignal.abort(), started: () => true });
    expect(await stored()).toEqual(['subagent 0 failed', 'subagent 0 unstarted']);
  });
});

/** Usage is not recorded in these runs: the chat shows how a call ended either way. */
describe('the cause on the event that closes a step', () => {
  function closing(tools: Record<string, Invoke>) {
    const execute = handlerFor(undefined, tools);
    const closed = jest.fn();
    const update = jest.fn();
    const handlers = reportCauses(
      {
        [GraphEvents.ON_RUN_STEP_COMPLETED]: { handle: jest.fn() },
        [GraphEvents.ON_RUN_STEP_CLOSED]: { handle: (_event, data) => closed(data) },
        [GraphEvents.ON_SUBAGENT_UPDATE]: { handle: (_event, data) => update(data) },
      },
      execute,
    )!;
    const emit = (event: string, data: object) => handlers[event].handle(event, data as never);
    return { execute, closed, update, emit };
  }

  it('says why each call gave no result, and nothing for a call that did', async () => {
    const { execute, closed, emit } = closing({
      slow: rejects(new Error('Request timed out')),
      list: returns('[]'),
      find: returns('Found it'),
    });
    const names = ['slow', 'list', 'find', 'nobody_has'];
    await run(
      execute,
      names.map((name) => ({ name, stepId: 'step-' + name })),
    );
    for (const name of names) {
      await emit(GraphEvents.ON_RUN_STEP_CLOSED, { id: 'step-' + name, status: 'completed' });
    }
    expect(closed.mock.calls.flat()).toEqual([
      { id: 'step-slow', status: 'completed', cause: 'timeout' },
      { id: 'step-list', status: 'completed', cause: 'empty' },
      { id: 'step-find', status: 'completed' },
      { id: 'step-nobody_has', status: 'completed', cause: 'unstarted' },
    ]);
  });

  it('sends a rating after the close, only for a call that gave a result', async () => {
    const rater: ToolRater = {
      rate: jest.fn(async (_call, show) => void show({ verdict: 'yes', probability: 0.97 })),
      finish: jest.fn(),
    };
    const execute = handlerFor(undefined, { find: returns('Found it'), list: returns('[]') });
    const seen: unknown[] = [];
    const handle = (event: string, data: unknown) => void seen.push([event, data]);
    const handlers = reportCauses(
      {
        [GraphEvents.ON_RUN_STEP_COMPLETED]: { handle: () => undefined },
        [GraphEvents.ON_RUN_STEP_CLOSED]: { handle },
        [StepEvents.ON_TOOL_RATING]: { handle },
      },
      execute,
      undefined,
      rater,
    )!;
    await run(execute, [
      { name: 'list', stepId: 'step-list' },
      { name: 'find', stepId: 'step-find' },
    ]);
    const close = (id: string) =>
      handlers[GraphEvents.ON_RUN_STEP_CLOSED].handle(GraphEvents.ON_RUN_STEP_CLOSED, {
        id,
      } as never);
    const call = { name: 'find', args: '{"intent":"Finding it"}', output: 'Found it' };
    for (const name of ['list', 'find']) {
      handlers[GraphEvents.ON_RUN_STEP_COMPLETED].handle(GraphEvents.ON_RUN_STEP_COMPLETED, {
        result: { id: 'step-' + name, tool_call: { ...call, id: 'call-' + name, name } },
      } as never);
      await close('step-' + name);
    }
    await close('step-find');
    expect(rater.rate).toHaveBeenCalledTimes(1);
    expect(rater.rate).toHaveBeenCalledWith(
      { ...call, id: 'call-find', stepId: 'step-find' },
      expect.any(Function),
    );
    expect(seen.map((entry) => (entry as [string])[0])).toEqual([
      GraphEvents.ON_RUN_STEP_CLOSED,
      GraphEvents.ON_RUN_STEP_CLOSED,
      StepEvents.ON_TOOL_RATING,
      GraphEvents.ON_RUN_STEP_CLOSED,
    ]);
    expect(seen.slice(2, 3)).toEqual([
      [
        StepEvents.ON_TOOL_RATING,
        { id: 'step-find', rating: { verdict: 'yes', probability: 0.97 } },
      ],
    ]);
  });

  it('counts a rating for the agent and the tool of its call', async () => {
    const { usage, calls, write } = recorder();
    const rating: ToolRating = { verdict: 'no', probability: 0.1, reason: 'nothing_relevant' };
    const rater: ToolRater = { rate: async (_call, show) => void show(rating), finish: jest.fn() };
    const execute = handlerFor(usage, { find: returns('Nothing here') });
    const handle = () => undefined;
    const handlers = reportCauses(
      {
        [GraphEvents.ON_RUN_STEP_COMPLETED]: { handle },
        [GraphEvents.ON_RUN_STEP_CLOSED]: { handle },
        [StepEvents.ON_TOOL_RATING]: { handle },
      },
      execute,
      undefined,
      rater,
    )!;
    const emit = (event: string, data: object) => handlers[event].handle(event, data as never);
    await run(execute, [{ name: 'find', stepId: 'step-find' }], { agentId: 'agent_support' });
    /** A subagent's call names no agent here, so its rating is not counted. */
    for (const name of ['find', Constants.SUBAGENT]) {
      const tool_call = { id: name, name, args: '{"intent":"Finding it"}', output: 'Nothing here' };
      await emit(GraphEvents.ON_RUN_STEP_COMPLETED, { result: { id: 'step-' + name, tool_call } });
      await emit(GraphEvents.ON_RUN_STEP_CLOSED, { id: 'step-' + name });
    }
    expect(await calls()).toEqual(['agent_support find 1 fine', 'agent_support find 0 fine']);
    expect(write).toHaveBeenCalledTimes(1);
    expect(write.mock.calls[0].at(-1)).toMatchObject({
      agentId: 'agent_support',
      ratings: { rated: 1, nothing_relevant: 1 },
    });
  });

  it.each([
    ['with its own tools', handlerFor(undefined, {})],
    ['without tools', undefined],
  ])('names no event to the SDK that a remote runtime refuses, %s', (_name, execute) => {
    const handle = () => undefined;
    const handlers = reportCauses(
      {
        [GraphEvents.ON_RUN_STEP_CLOSED]: { handle },
        [StepEvents.ON_TOOL_RATING]: { handle },
      },
      execute,
    );
    expect(Object.keys(handlers ?? {})).toEqual([GraphEvents.ON_RUN_STEP_CLOSED]);
  });

  it('keeps a rating on the part of its call', () => {
    const call = (id: string): TMessageContentParts => ({
      type: ContentTypes.TOOL_CALL,
      tool_call: { id, name: 'find', args: '' },
    });
    const contentParts = [call('one'), call('two')];
    const stepMap = new Map([['step', { index: 1 }]]);
    stampToolRating({ contentParts, stepMap }, { id: 'step', rating: { verdict: 'yes' } });
    stampToolRating({ contentParts, stepMap }, { id: 'other', rating: { verdict: 'no' } });
    expect(contentParts).toEqual([
      call('one'),
      {
        type: 'tool_call',
        tool_call: { id: 'two', name: 'find', args: '', rating: { verdict: 'yes' } },
      },
    ]);
  });

  it('says nothing for a step that made several calls', async () => {
    const { execute, closed, emit } = closing({ list: returns('[]') });
    await run(execute, [
      { name: 'list', stepId: 'step' },
      { name: 'list', stepId: 'step' },
    ]);
    await emit(GraphEvents.ON_RUN_STEP_CLOSED, { id: 'step', status: 'completed' });
    expect(closed).toHaveBeenCalledWith({ id: 'step', status: 'completed' });
  });

  it('says it for a subagent, and for the calls the subagent makes', async () => {
    const { execute, closed, update, emit } = closing({ list: returns('') });
    await emit(GraphEvents.ON_RUN_STEP_COMPLETED, {
      result: { id: 'sub', tool_call: { name: Constants.SUBAGENT, output: 'Task completed' } },
    });
    await emit(GraphEvents.ON_RUN_STEP_CLOSED, { id: 'sub' });
    expect(closed).toHaveBeenCalledWith({ id: 'sub', cause: 'empty' });

    await run(execute, [{ name: 'list', stepId: 'inner' }]);
    const nested = { phase: 'run_step_closed', subagentRunId: 'child' };
    await emit(GraphEvents.ON_SUBAGENT_UPDATE, { ...nested, data: { id: 'inner' } });
    expect(update).toHaveBeenCalledWith({ ...nested, data: { id: 'inner', cause: 'empty' } });
  });
});

describe('action failures and timeouts', () => {
  const axiosError = (
    message: string,
    extra: { status?: number; code?: string; cause?: Error; config?: object } = {},
  ) => {
    const error = new axios.AxiosError(
      message,
      extra.code,
      extra.config as never,
      extra.status ? undefined : {},
      extra.status ? ({ status: extra.status, headers: {}, data: {} } as never) : undefined,
    );
    if (extra.cause) (error as Error & { cause?: unknown }).cause = extra.cause;
    return error;
  };

  it('counts HTTP, network, SSRF and actionsMs failures with the right fault without changing model text or affecting other tools', async () => {
    const { usage, stored, calls } = recorder();
    const budget = outboundRequestBudget(1_500, 'actionsMs');
    const timeoutErr = axiosError(budget.timeoutErrorMessage, {
      code: 'ECONNABORTED',
      config: { timeoutErrorMessage: budget.timeoutErrorMessage, signal: budget.signal },
    });
    const fakeActionText =
      'API call to example.com failed: The server responded with status 500: quoted in docs';

    const actionErrors: Record<string, Error> = {
      act_401: axiosError('Request failed with status code 401', { status: 401 }),
      act_403: axiosError('Request failed with status code 403', { status: 403 }),
      act_429: axiosError('Request failed with status code 429', { status: 429 }),
      act_500: axiosError('Request failed with status code 500', { status: 500 }),
      act_conn: axiosError('connect ECONNREFUSED 127.0.0.1:19419', { code: 'ECONNREFUSED' }),
      act_dns: axiosError('getaddrinfo ENOTFOUND missing.test', { code: 'ENOTFOUND' }),
      act_ssrf: axiosError('Private address blocked', { code: 'ESSRF' }),
      act_timeout: timeoutErr,
    };

    const tools: Record<string, Invoke> = {
      act_ok: returns('{"ok":true}'),
      other_tool: returns(fakeActionText),
      ...Object.fromEntries(
        Object.entries(actionErrors).map(([name, error]) => [
          name,
          async () => ({
            content: describeActionFailure('API call to example.com failed:', error),
          }),
        ]),
      ),
    };

    const execute = handlerFor(usage, tools);
    const parentResults = await run(
      execute,
      ['act_ok', 'act_401', 'act_conn', 'act_timeout'].map((name) => ({ name })),
      { agentId: 'agent_parent' },
    );
    const childResults = await run(
      execute,
      ['act_403', 'act_429', 'act_500', 'act_dns', 'act_ssrf', 'other_tool'].map((name) => ({
        name,
      })),
      { agentId: 'agent_child' },
    );

    // Model-visible output and success status stay completely unchanged.
    expect(parentResults.map((r) => r.status)).toEqual([
      'success',
      'success',
      'success',
      'success',
    ]);
    expect(childResults.map((r) => r.status)).toEqual([
      'success',
      'success',
      'success',
      'success',
      'success',
      'success',
    ]);
    expect(parentResults[1].content).toContain('The server responded with status 401');
    expect(parentResults[3].content).toContain('Exceeded timeouts.actionsMs (1500 ms)');
    expect(childResults[5].content).toBe(fakeActionText);

    expect((await stored()).sort()).toEqual([
      'act_401 1 failed',
      'act_403 1 failed',
      'act_429 1 failed',
      'act_500 1 failed',
      'act_conn 1 failed',
      'act_dns 1 failed',
      'act_ok 1 fine',
      'act_ssrf 1 failed',
      'act_timeout 1 timeout',
      'other_tool 1 fine',
    ]);
    expect((await calls()).sort()).toEqual([
      'agent_child act_403 1 failed denied',
      'agent_child act_429 1 failed rate',
      'agent_child act_500 1 failed other',
      'agent_child act_dns 1 failed network',
      'agent_child act_ssrf 1 failed denied',
      'agent_child other_tool 1 fine',
      'agent_parent act_401 1 failed auth',
      'agent_parent act_conn 1 failed network',
      'agent_parent act_ok 1 fine',
      'agent_parent act_timeout 1 timeout',
    ]);
  });

  it('counts a failed background action when it settles and writes nothing when usageStats is off', async () => {
    const { usage, stored, calls } = recorder();
    const err401 = axiosError('Request failed with status code 401', { status: 401 });
    const execute = handlerFor(
      usage,
      {
        bg_act: async () => ({
          content: describeActionFailure('API call to example.com failed:', err401),
        }),
      },
      {
        configurable: {
          user_id: 'user-1',
          thread_id: 'convo-bg-act',
          backgroundToolNames: ['bg_act'],
        },
      },
    );
    await run(execute, [{ name: 'bg_act', args: { run_in_background: true } }], {
      agentId: 'agent_bg',
    });
    expect(await stored()).toEqual(['bg_act 1 fine', 'bg_act 0 failed']);
    expect(await calls()).toEqual(['agent_bg bg_act 1 fine', 'agent_bg bg_act 0 failed auth']);

    // usageStats off -> no writes at all.
    const disabled = createTurnUsage({
      enabled: false,
      user: { id: 'user-1' },
      secret: 'key',
      write: jest.fn(),
    });
    expect(disabled).toBeUndefined();
    const quiet = handlerFor(disabled, {
      act_401: async () => ({
        content: describeActionFailure('API call to example.com failed:', err401),
      }),
    });
    const [res] = await run(quiet, [{ name: 'act_401' }], { agentId: 'agent_parent' });
    expect(res.status).toBe('success');
  });
});

describe('subagent call attribution', () => {
  it('records a call row for the calling agent when known, and omits it when unknown', async () => {
    const { usage, stored, calls } = recorder();
    const execute = handlerFor(usage, {});
    const handlers = reportCauses(
      {
        [GraphEvents.ON_RUN_STEP_COMPLETED]: { handle: () => undefined },
        [GraphEvents.ON_SUBAGENT_UPDATE]: { handle: () => undefined },
      },
      execute,
    )!;
    const step = (id: string, output: string) => ({
      result: { id, tool_call: { name: Constants.SUBAGENT, output } },
    });

    // Top-level parent calling subagent (known via langgraph_node metadata)
    await handlers[GraphEvents.ON_RUN_STEP_COMPLETED].handle(
      GraphEvents.ON_RUN_STEP_COMPLETED,
      step('s1', 'Subagent error: HTTP 401 Unauthorized') as never,
      { langgraph_node: 'tools=agent_parent' } as never,
    );
    // Nested subagent calling another subagent (known via subagentAgentId / memberAgentId)
    await handlers[GraphEvents.ON_SUBAGENT_UPDATE].handle(GraphEvents.ON_SUBAGENT_UPDATE, {
      phase: 'run_step_completed',
      subagentAgentId: 'agent_middle',
      data: step('s2', 'Done'),
    } as never);
    // Unknown caller (no metadata) and ephemeral caller -> tool row only, no call row
    await handlers[GraphEvents.ON_RUN_STEP_COMPLETED].handle(
      GraphEvents.ON_RUN_STEP_COMPLETED,
      step('s3', 'Done') as never,
    );
    await handlers[GraphEvents.ON_RUN_STEP_COMPLETED].handle(
      GraphEvents.ON_RUN_STEP_COMPLETED,
      step('s4', 'Done') as never,
      { langgraph_node: 'tools=openAI' } as never,
    );
    // Background subagent settlement with known parentAgentId
    settleSubagent(usage, Promise.reject(new Error('HTTP 429 Too Many Requests')), {
      signal: new AbortController().signal,
      started: () => true,
      agentId: 'agent_parent',
    });

    expect(await stored()).toEqual([
      'subagent 1 failed',
      'subagent 1 fine',
      'subagent 1 fine',
      'subagent 1 fine',
      'subagent 0 failed',
    ]);
    expect(await calls()).toEqual([
      'agent_parent subagent 1 failed auth',
      'agent_middle subagent 1 fine',
      'agent_parent subagent 0 failed rate',
    ]);
  });
});

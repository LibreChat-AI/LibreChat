import { UNKNOWN_TOOL } from 'librechat-data-provider';
import { Constants, GraphEvents, createToolSearch } from '@librechat/agents';
import type {
  EventHandler,
  ToolCallRequest,
  ToolExecuteResult,
  ToolExecuteBatchRequest,
} from '@librechat/agents';
import type { ToolExecuteOptions } from '~/agents/handlers';
import { createAttachedWorkspaceBashTool } from '~/code/command';
import { backgroundTaskRegistry } from '~/agents/background';
import { createToolExecuteHandler } from '~/agents/handlers';
import { WorkspaceToolHttpError } from '~/code/workspace';
import { countSubagents, settleSubagent } from './tools';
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
      .map(({ itemId, uses = 1, cause = 'fine' }) => [itemId, uses, cause].join(' '));
  };
  return { usage, write, stored };
}

type Invoke = (args: unknown, config: { signal?: AbortSignal }) => Promise<object>;

function handlerFor(
  usage: ToolExecuteOptions['turnUsage'],
  tools: Record<string, Invoke | object>,
  options: Partial<ToolExecuteOptions> & { configurable?: Record<string, unknown> } = {},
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
    const create = jest
      .spyOn(backgroundTaskRegistry, 'create')
      .mockReturnValue({ atCapacity: true, scope: 'conversation' } as never);
    await run(handlerFor(usage, { lookup: returns('x') }), [call], {
      configurable: configurable('full'),
      metadata: { thread_id: 'full' },
    });
    create.mockRestore();
    expect(await stored()).toEqual(['lookup 1 unstarted']);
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
    const handlers = countSubagents(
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

  it('leaves the handlers as they are while usage is off', () => {
    const handlers = { [GraphEvents.ON_RUN_STEP_COMPLETED]: { handle: jest.fn() } };
    expect(countSubagents(handlers, handlerFor(undefined, {}))).toBe(handlers);
  });
});

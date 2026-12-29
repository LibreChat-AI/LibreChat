import { AIMessage, HumanMessage } from '@librechat/agents/langchain/messages';
import type { TerminalSteerHookInput } from '../steering/runtime';
import type { RunTasksParams } from './tasks';
import {
  backgroundTaskRegistry,
  runCheckBackgroundTask,
  BackgroundTaskRegistryClass,
} from '../background';
import { createRunTasks } from './tasks';

const USER = 'user-1';
const CONVERSATION = 'conversation-1';
const LIMIT_MS = 60_000;

function setup({ runEndWaitMs = LIMIT_MS, ...overrides }: { runEndWaitMs?: number } & object = {}) {
  const registry = new BackgroundTaskRegistryClass();
  const stop = new AbortController();
  const params: RunTasksParams = {
    runId: 'run-1',
    userId: USER,
    conversationId: CONVERSATION,
    signal: stop.signal,
    agents: [{ backgroundToolNames: ['bash_tool'] }],
    appConfig: { endpoints: { agents: { backgroundTasks: { runEndWaitMs } } } } as never,
    ...overrides,
  };
  let calls = 0;
  /** Starts a task. One that is asked to stop fails, unless it does not listen. */
  const start = ({ messageId = 'run-1', deaf = false } = {}) => {
    const cancelled = jest.fn();
    const { task } = registry.create({
      userId: USER,
      conversationId: CONVERSATION,
      toolCallId: `call-${++calls}`,
      toolName: 'bash_tool',
      messageId,
      requestCancellation: () => {
        cancelled();
        if (!deaf) registry.fail(USER, CONVERSATION, id, 'stopped');
      },
    } as Parameters<typeof registry.create>[0]) as { task: { id: string } };
    const id = task.id;
    return {
      id,
      cancelled,
      end: () => registry.complete(USER, CONVERSATION, id, { content: 'ok' }),
    };
  };
  const tasks = createRunTasks(params, registry);
  return { registry, stop, start, tasks: tasks!, params };
}

const input = (overrides: Partial<TerminalSteerHookInput> = {}) =>
  ({
    messages: [new HumanMessage('Hi'), new AIMessage('It runs.')],
    continuationBudgetRemaining: 8,
    continuationPlanned: false,
    continuationPrevented: false,
    ...overrides,
  }) as TerminalSteerHookInput;

const never = new AbortController().signal;
const note = (output: { injectedMessages?: Array<{ content: unknown }> }) =>
  String(output.injectedMessages?.[0].content);

describe('createRunTasks', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('is there only for a run with an agent that can start something in the background', () => {
    const { params, registry } = setup();
    expect(createRunTasks({ ...params, agents: [{}] }, registry)).toBeUndefined();
    expect(
      createRunTasks({ ...params, agents: [{}, { backgroundToolNames: ['a'] }] }, registry),
    ).toBeDefined();
  });

  it('waits ten minutes where nothing is configured', () => {
    const { params, registry } = setup();
    const tasks = createRunTasks({ ...params, appConfig: undefined }, registry);
    expect(tasks?.hookMs).toBeGreaterThan(600_000);
  });

  it('ends a run without open tasks at once', async () => {
    const { tasks, start } = setup();
    start({ messageId: 'another-run' });
    expect(tasks.isOpen()).toBe(false);
    await expect(tasks.hook(input(), never)).resolves.toEqual({ decision: 'continue' });
  });

  it('waits for every task, and then has the model finish its answer', async () => {
    const { tasks, start } = setup();
    const [one, two] = [start(), start()];
    const ended = jest.fn();
    const output = Promise.resolve(tasks.hook(input(), never)).then((value) => {
      ended();
      return value;
    });
    await jest.advanceTimersByTimeAsync(5_000);
    one.end();
    await jest.advanceTimersByTimeAsync(5_000);
    expect(ended).not.toHaveBeenCalled();
    two.end();
    const result = await output;
    expect(result).toMatchObject({ decision: 'block' });
    expect(note(result)).toContain(`${one.id} (bash_tool): completed`);
    expect(note(result)).toContain(`${two.id} (bash_tool): completed`);
    expect(one.cancelled).not.toHaveBeenCalled();
  });

  it('says once that a task has ended', async () => {
    const { tasks, start } = setup();
    start().end();
    await expect(tasks.hook(input(), never)).resolves.toMatchObject({ decision: 'block' });
    expect(tasks.isOpen()).toBe(false);
    await expect(tasks.hook(input(), never)).resolves.toEqual({ decision: 'continue' });
  });

  it('cancels at the limit, which is one for the whole run', async () => {
    const { tasks, start } = setup();
    const one = start();
    const first = tasks.hook(input(), never);
    await jest.advanceTimersByTimeAsync(LIMIT_MS / 2);
    one.end();
    await first;

    const two = start();
    const second = tasks.hook(input(), never);
    await jest.advanceTimersByTimeAsync(LIMIT_MS / 2 - 1);
    expect(two.cancelled).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(two.cancelled).toHaveBeenCalledTimes(1);
    expect(note(await second)).toMatch(/\(bash_tool\): (cancelled|error)/);

    const three = start();
    const third = tasks.hook(input(), never);
    await jest.advanceTimersByTimeAsync(0);
    expect(three.cancelled).toHaveBeenCalledTimes(1);
    await third;
  });

  it('cancels at once with a limit of zero', async () => {
    const { tasks, start } = setup({ runEndWaitMs: 0 });
    const one = start();
    const output = tasks.hook(input(), never);
    await jest.advanceTimersByTimeAsync(0);
    expect(one.cancelled).toHaveBeenCalledTimes(1);
    await expect(output).resolves.toMatchObject({ decision: 'block' });
  });

  it('does not wait on for a task that does not listen, nor longer than the hook may take', async () => {
    const { tasks, start } = setup();
    start({ deaf: true });
    const begun = Date.now();
    const output = Promise.resolve(tasks.hook(input(), never)).then((value) => ({
      value,
      took: Date.now() - begun,
    }));
    await jest.advanceTimersByTimeAsync(tasks.hookMs);
    const { value, took } = await output;
    expect(took).toBeLessThan(tasks.hookMs);
    expect(note(value)).toContain('it has not stopped yet');
  });

  it.each([
    ['no continuation is left', { continuationBudgetRemaining: 0 }],
    ['the run goes on anyway', { continuationPlanned: true }],
    ['it may not go on', { continuationPrevented: true }],
    ['it was stopped', { stopReason: 'aborted' }],
    [
      'it ends with a call for its caller',
      {
        messages: [new AIMessage({ content: '', tool_calls: [{ id: 'c', name: 'f', args: {} }] })],
      },
    ],
  ])('adds nothing when %s', async (_, given) => {
    const { tasks, start } = setup();
    start();
    await expect(
      tasks.hook(input(given as Partial<TerminalSteerHookInput>), never),
    ).resolves.toEqual({ decision: 'continue' });
  });

  it('ends its wait when the run is stopped', async () => {
    const { tasks, start, stop } = setup();
    start();
    const output = tasks.hook(input(), never);
    await jest.advanceTimersByTimeAsync(1_000);
    stop.abort();
    await expect(output).resolves.toEqual({ decision: 'continue' });
  });

  it('cancels only what its own run still runs', () => {
    const { tasks, start } = setup();
    const [own, other, done] = [start(), start({ messageId: 'another-run' }), start()];
    done.end();
    tasks.cancel();
    expect(own.cancelled).toHaveBeenCalledTimes(1);
    expect(other.cancelled).not.toHaveBeenCalled();
    expect(done.cancelled).not.toHaveBeenCalled();
  });

  it('lets the tasks of a paused run go on until its response is over', async () => {
    const { tasks, start } = setup();
    const one = start();
    const isOver = jest
      .fn<Promise<boolean>, []>()
      .mockResolvedValueOnce(false)
      .mockRejectedValueOnce(new Error('no store'))
      .mockResolvedValue(true);
    tasks.keepUntil(isOver);
    await jest.advanceTimersByTimeAsync(9_000);
    expect(one.cancelled).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(2_000);
    expect(one.cancelled).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(60_000);
    expect(isOver).toHaveBeenCalledTimes(3);
  });
});

describe('what the model has seen for itself', () => {
  it.each(['poll', 'cancel'])('is not announced again after a %s', async (action) => {
    const { params } = setup();
    const tasks = createRunTasks({ ...params, userId: `seen-${action}` })!;
    const place = { userId: `seen-${action}`, conversationId: CONVERSATION };
    const { task } = backgroundTaskRegistry.create({
      ...place,
      toolCallId: 'call',
      toolName: 'bash_tool',
      messageId: 'run-1',
      requestCancellation: () => undefined,
    }) as { task: { id: string } };
    if (action === 'poll') {
      backgroundTaskRegistry.complete(place.userId, CONVERSATION, task.id, { content: 'ok' });
    }
    expect(tasks.isOpen()).toBe(true);
    await runCheckBackgroundTask({
      ...place,
      generationId: 'run-1',
      endsWithRun: true,
      args: { background_task_id: task.id, action },
    });
    expect(tasks.isOpen()).toBe(false);
    backgroundTaskRegistry.fail(place.userId, CONVERSATION, task.id, 'cleanup');
  });
});

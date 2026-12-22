import { InMemorySubagentTaskStore } from '@librechat/agents';
import type { BackgroundToolResultClaim } from '@librechat/data-schemas';
import type { PendingBackgroundCompletion } from './backgroundCompletion';
import {
  backgroundTaskRegistry,
  registerBackgroundTaskTool,
  buildBackgroundHandleContent,
} from './background';
import { checkBackgroundTask, parseBackgroundWait, waitForBackgroundTask } from './backgroundWait';

let sequence = 0;

function scope(): { userId: string; conversationId: string } {
  sequence += 1;
  return { userId: `wait-user-${sequence}`, conversationId: `wait-convo-${sequence}` };
}

function startTask(
  ids: { userId: string; conversationId: string },
  toolCallId = 'call',
  messageId?: string,
): string {
  const created = backgroundTaskRegistry.create({
    ...ids,
    toolCallId,
    toolName: 'bash_tool',
    ...(messageId != null && { messageId }),
  });
  if ('atCapacity' in created) {
    throw new Error('unexpected capacity');
  }
  return created.task.id;
}

function later(ms: number, action: () => void): void {
  setTimeout(action, ms);
}

function pendingList(
  completions: () => PendingBackgroundCompletion[],
): Parameters<typeof checkBackgroundTask>[0]['pendingCompletions'] {
  return {
    list: jest.fn(async () => ({ completions: completions(), dead: [], complete: true })),
    listSubagentWakeups: jest.fn(async () => ({ taskIds: [], complete: true })),
    discard: jest.fn(async () => 'not_pending' as const),
    settleClaimed: jest.fn(async () => true),
  };
}

describe('wait_s guidance', () => {
  it.each([false, true])('advertises wait_s in the tool (wake-ups %s)', (wakeups) => {
    const [definition] = registerBackgroundTaskTool({
      toolRegistry: undefined,
      toolDefinitions: [],
      subagentCompletionWakeups: wakeups,
    }).toolDefinitions;
    expect(definition.description).toContain('wait_s');
    expect(definition.parameters?.properties?.wait_s).toMatchObject({ type: 'number' });
  });

  it.each([{}, { completionWakeup: true }, { liveArtifactPollRequired: true }])(
    'tells the model to wait rather than poll or sleep: %j',
    (options) => {
      const handle = JSON.parse(
        buildBackgroundHandleContent(
          { id: 'task', toolName: 'bash_tool', status: 'running' },
          options,
        ),
      );
      expect(handle.message).toContain('wait_s');
    },
  );
});

describe('parseBackgroundWait', () => {
  it('treats an absent or non-positive wait as an instant poll', () => {
    expect(parseBackgroundWait({}, 300_000)).toEqual({ waitMs: 0 });
    expect(parseBackgroundWait({ wait_s: 0 }, 300_000)).toEqual({ waitMs: 0 });
    expect(parseBackgroundWait({ wait_s: -5 }, 300_000)).toEqual({ waitMs: 0 });
  });

  it('accepts numeric strings and clamps to the deployment cap', () => {
    expect(parseBackgroundWait({ wait_s: '2.5' }, 300_000)).toEqual({ waitMs: 2_500 });
    expect(parseBackgroundWait({ wait_s: 900 }, 120_000)).toEqual({ waitMs: 120_000 });
    expect(parseBackgroundWait({ wait_s: 30 }, 0)).toEqual({ waitMs: 0 });
  });

  it('rejects a non-numeric wait and a wait on a control action', () => {
    expect(parseBackgroundWait({ wait_s: 'soon' }, 300_000)).toHaveProperty('error');
    expect(parseBackgroundWait({ wait_s: 5, action: 'cancel' }, 300_000)).toHaveProperty('error');
  });
});

describe('checkBackgroundTask with wait_s', () => {
  it('returns the settled result as soon as the task finishes', async () => {
    const ids = scope();
    const taskId = startTask(ids);
    const admit = jest.fn();
    later(40, () =>
      backgroundTaskRegistry.complete(ids.userId, ids.conversationId, taskId, {
        content: 'done output',
      }),
    );

    const startedAt = Date.now();
    const check = await checkBackgroundTask({
      registry: backgroundTaskRegistry,
      ...ids,
      args: { background_task_id: taskId, wait_s: 10 },
      admit,
    });

    expect(Date.now() - startedAt).toBeLessThan(2_000);
    expect(check.aborted).toBe(false);
    const payload = JSON.parse(check.aborted ? '{}' : check.content);
    expect(payload).toMatchObject({
      background_task_id: taskId,
      status: 'completed',
      result: 'done output',
      timed_out: false,
    });
    expect(admit).toHaveBeenCalledTimes(1);
  });

  it('times out with the running payload when the task does not finish', async () => {
    const ids = scope();
    const taskId = startTask(ids);

    const startedAt = Date.now();
    const check = await checkBackgroundTask({
      registry: backgroundTaskRegistry,
      ...ids,
      args: { background_task_id: taskId, wait_s: 0.15 },
    });

    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(140);
    expect(check.aborted).toBe(false);
    expect(JSON.parse(check.aborted ? '{}' : check.content)).toMatchObject({
      background_task_id: taskId,
      status: 'running',
      timed_out: true,
    });
    backgroundTaskRegistry.fail(ids.userId, ids.conversationId, taskId, 'cleanup');
  });

  it('caps the wait at the deployment maximum', async () => {
    const ids = scope();
    const taskId = startTask(ids);

    const startedAt = Date.now();
    const check = await checkBackgroundTask({
      registry: backgroundTaskRegistry,
      ...ids,
      args: { background_task_id: taskId, wait_s: 300 },
      maxWaitMs: 100,
    });

    expect(Date.now() - startedAt).toBeLessThan(2_000);
    expect(JSON.parse(check.aborted ? '{}' : check.content)).toMatchObject({ timed_out: true });
    backgroundTaskRegistry.fail(ids.userId, ids.conversationId, taskId, 'cleanup');
  });

  it('keeps an instant poll unchanged when waiting is disabled or not requested', async () => {
    const ids = scope();
    const taskId = startTask(ids);

    for (const check of [
      await checkBackgroundTask({
        registry: backgroundTaskRegistry,
        ...ids,
        args: { background_task_id: taskId, wait_s: 30 },
        maxWaitMs: 0,
      }),
      await checkBackgroundTask({
        registry: backgroundTaskRegistry,
        ...ids,
        args: { background_task_id: taskId },
      }),
    ]) {
      const payload = JSON.parse(check.aborted ? '{}' : check.content);
      expect(payload.status).toBe('running');
      expect(payload).not.toHaveProperty('timed_out');
    }
    backgroundTaskRegistry.fail(ids.userId, ids.conversationId, taskId, 'cleanup');
  });

  it('ends an aborted wait without admitting the call or claiming a result', async () => {
    const ids = scope();
    const controller = new AbortController();
    const claimBackgroundToolResult = jest.fn(
      async (): Promise<BackgroundToolResultClaim> => ({ status: 'not_found' }),
    );
    const admit = jest.fn();
    later(30, () => controller.abort());

    const check = await checkBackgroundTask({
      registry: backgroundTaskRegistry,
      ...ids,
      args: { background_task_id: 'remote-task', wait_s: 10 },
      pendingCompletions: pendingList(() => [
        {
          taskId: 'remote-task',
          toolCallId: 'remote-call',
          toolName: 'bash_tool',
          dispatchedAt: new Date(),
          claimedByWakeup: false,
        },
      ]),
      claimBackgroundToolResult,
      signal: controller.signal,
      admit,
    });

    expect(check).toEqual({ aborted: true });
    expect(admit).not.toHaveBeenCalled();
    expect(claimBackgroundToolResult).not.toHaveBeenCalled();
  });

  it('returns promptly when shutdown begins, reporting the task still running', async () => {
    const ids = scope();
    const taskId = startTask(ids);
    const shutdown = new AbortController();
    later(30, () => shutdown.abort());

    const startedAt = Date.now();
    const check = await checkBackgroundTask({
      registry: backgroundTaskRegistry,
      ...ids,
      args: { background_task_id: taskId, wait_s: 10 },
      shutdownSignal: shutdown.signal,
    });

    expect(Date.now() - startedAt).toBeLessThan(2_000);
    expect(JSON.parse(check.aborted ? '{}' : check.content)).toMatchObject({
      status: 'running',
      timed_out: true,
    });
    backgroundTaskRegistry.fail(ids.userId, ids.conversationId, taskId, 'cleanup');
  });

  it('rejects wait_s on a control action', async () => {
    const ids = scope();
    const check = await checkBackgroundTask({
      registry: backgroundTaskRegistry,
      ...ids,
      args: { background_task_id: 'any', action: 'cancel', wait_s: 5 },
    });
    expect(JSON.parse(check.aborted ? '{}' : check.content)).toMatchObject({ status: 'invalid' });
  });

  it('re-polls a just-settled result while its receipt is still being made durable', async () => {
    const ids = scope();
    const created = backgroundTaskRegistry.create({
      ...ids,
      toolCallId: 'persisting-call',
      toolName: 'bash_tool',
      messageId: 'dispatch-message',
    });
    if ('atCapacity' in created) {
      throw new Error('unexpected capacity');
    }
    const taskId = created.task.id;
    backgroundTaskRegistry.markCompletionWakeup(ids.userId, ids.conversationId, taskId, {
      renew: jest.fn(async () => true),
      retire: jest.fn(async () => true),
    });
    let calls = 0;
    const claimBackgroundToolResult = jest.fn(async (): Promise<BackgroundToolResultClaim> => {
      calls += 1;
      return calls < 4
        ? { status: 'not_ready' }
        : { status: 'acquired', results: [], messageId: 'dispatch-message' };
    });
    later(20, () =>
      backgroundTaskRegistry.complete(ids.userId, ids.conversationId, taskId, {
        content: 'durable output',
      }),
    );

    const check = await checkBackgroundTask({
      registry: backgroundTaskRegistry,
      ...ids,
      args: { background_task_id: taskId, wait_s: 10 },
      toolCallId: 'poll-call',
      generationId: 'later-turn',
      claimBackgroundToolResult,
    });

    expect(JSON.parse(check.aborted ? '{}' : check.content)).toMatchObject({
      background_task_id: taskId,
      status: 'completed',
      result: 'durable output',
      timed_out: false,
    });
    expect(claimBackgroundToolResult).toHaveBeenCalledTimes(4);
  });

  it.each([
    ['reports the call as stopped when the result is not durable yet', 'not_ready'],
    ['returns the result when the poll under way claimed it', 'acquired'],
  ] as const)('%s', async (_name, status) => {
    const ids = scope();
    const taskId = startTask(ids, 'persisting-call', 'dispatch-message');
    backgroundTaskRegistry.markCompletionWakeup(ids.userId, ids.conversationId, taskId, {
      renew: jest.fn(async () => true),
      retire: jest.fn(async () => true),
    });
    backgroundTaskRegistry.complete(ids.userId, ids.conversationId, taskId, { content: 'output' });
    const stop = new AbortController();
    let calls = 0;
    /** Each poll claims twice; Stop lands during the second poll. */
    const claimBackgroundToolResult = async (): Promise<BackgroundToolResultClaim> => {
      calls += 1;
      if (calls < 3) return { status: 'not_ready' };
      stop.abort();
      return status === 'acquired'
        ? { status, results: [], messageId: 'dispatch-message' }
        : { status };
    };

    const check = await checkBackgroundTask({
      registry: backgroundTaskRegistry,
      ...ids,
      args: { background_task_id: taskId, wait_s: 10 },
      toolCallId: 'poll-call',
      generationId: 'later-turn',
      claimBackgroundToolResult,
      signal: stop.signal,
    });

    if (status === 'not_ready') {
      expect(check).toEqual({ aborted: true });
      return;
    }
    expect(JSON.parse(check.aborted ? '{}' : check.content)).toMatchObject({
      status: 'completed',
      result: 'output',
      timed_out: false,
    });
  });
});

describe('checkBackgroundTask wait races', () => {
  it('does not miss a local settle that lands while another source is being read', async () => {
    const ids = scope();
    const taskId = startTask(ids);
    const pendingCompletions = pendingList(() => {
      backgroundTaskRegistry.complete(ids.userId, ids.conversationId, taskId, { content: 'raced' });
      return [];
    });

    const startedAt = Date.now();
    const check = await checkBackgroundTask({
      registry: backgroundTaskRegistry,
      ...ids,
      args: { wait_s: 10 },
      pendingCompletions,
    });

    expect(Date.now() - startedAt).toBeLessThan(2_000);
    expect(JSON.parse(check.aborted ? '{}' : check.content)).toMatchObject({ timed_out: false });
  });

  it('claims nothing when a stop lands during a read that finds nothing to wait on', async () => {
    const ids = scope();
    const controller = new AbortController();
    const admit = jest.fn();
    const claimBackgroundToolResult = jest.fn(
      async (): Promise<BackgroundToolResultClaim> => ({ status: 'not_found' }),
    );
    const pendingCompletions = pendingList(() => {
      controller.abort();
      return [];
    });

    const check = await checkBackgroundTask({
      registry: backgroundTaskRegistry,
      ...ids,
      args: { background_task_id: 'unknown-task', wait_s: 10 },
      pendingCompletions,
      claimBackgroundToolResult,
      signal: controller.signal,
      admit,
    });

    expect(check).toEqual({ aborted: true });
    expect(admit).not.toHaveBeenCalled();
    expect(claimBackgroundToolResult).not.toHaveBeenCalled();
  });
});

describe('checkBackgroundTask slow reads', () => {
  const slowPending = (): Parameters<typeof checkBackgroundTask>[0]['pendingCompletions'] => ({
    list: jest.fn(
      () =>
        new Promise((resolve) =>
          setTimeout(() => resolve({ completions: [], dead: [], complete: true }), 3_000),
        ),
    ),
    listSubagentWakeups: jest.fn(async () => ({ taskIds: [], complete: true })),
    discard: jest.fn(async () => 'not_pending' as const),
    settleClaimed: jest.fn(async () => true),
  });

  it('ends at its deadline even while a listing is still in flight', async () => {
    const ids = scope();
    const startedAt = Date.now();
    const outcome = await waitForBackgroundTask({
      registry: backgroundTaskRegistry,
      ...ids,
      taskId: 'slow-task',
      waitMs: 100,
      pendingCompletions: slowPending(),
    });

    expect(outcome).toBe('timed_out');
    expect(Date.now() - startedAt).toBeLessThan(1_000);
  });

  it('ends promptly on a stop while a listing is still in flight', async () => {
    const ids = scope();
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 30);
    const startedAt = Date.now();
    const outcome = await waitForBackgroundTask({
      registry: backgroundTaskRegistry,
      ...ids,
      taskId: 'slow-task',
      waitMs: 10_000,
      pendingCompletions: slowPending(),
      signal: controller.signal,
    });

    expect(outcome).toBe('aborted');
    expect(Date.now() - startedAt).toBeLessThan(1_000);
  });
});

describe('checkBackgroundTask wait-for-any', () => {
  it('returns once any task running at the start finishes', async () => {
    const ids = scope();
    const first = startTask(ids, 'first');
    const second = startTask(ids, 'second');
    later(40, () =>
      backgroundTaskRegistry.complete(ids.userId, ids.conversationId, second, { content: 'b' }),
    );

    const startedAt = Date.now();
    const check = await checkBackgroundTask({
      registry: backgroundTaskRegistry,
      ...ids,
      args: { wait_s: 10 },
    });

    expect(Date.now() - startedAt).toBeLessThan(2_000);
    const payload = JSON.parse(check.aborted ? '{}' : check.content);
    expect(payload.timed_out).toBe(false);
    expect(
      payload.tasks.map((task: { background_task_id: string; status: string }) => [
        task.background_task_id,
        task.status,
      ]),
    ).toEqual(
      expect.arrayContaining([
        [first, 'running'],
        [second, 'completed'],
      ]),
    );
    backgroundTaskRegistry.fail(ids.userId, ids.conversationId, first, 'cleanup');
  });

  it('returns at once when nothing is running', async () => {
    const ids = scope();
    const startedAt = Date.now();
    const check = await checkBackgroundTask({
      registry: backgroundTaskRegistry,
      ...ids,
      args: { wait_s: 10 },
    });

    expect(Date.now() - startedAt).toBeLessThan(500);
    expect(JSON.parse(check.aborted ? '{}' : check.content)).toMatchObject({
      tasks: [],
      outstanding: 0,
      timed_out: false,
    });
  });

  it('is not satisfied by a task that had already finished', async () => {
    const ids = scope();
    const done = startTask(ids, 'done');
    backgroundTaskRegistry.complete(ids.userId, ids.conversationId, done, { content: 'old' });
    const running = startTask(ids, 'running');

    const check = await checkBackgroundTask({
      registry: backgroundTaskRegistry,
      ...ids,
      args: { wait_s: 0.1 },
    });

    expect(JSON.parse(check.aborted ? '{}' : check.content)).toMatchObject({ timed_out: true });
    backgroundTaskRegistry.fail(ids.userId, ids.conversationId, running, 'cleanup');
  });

  it('waits on a task running on another replica through the durable listing', async () => {
    const ids = scope();
    let settled = false;
    later(40, () => {
      settled = true;
    });
    const pendingCompletions = pendingList(() => [
      {
        taskId: 'elsewhere',
        toolCallId: 'elsewhere-call',
        toolName: 'bash_tool',
        dispatchedAt: new Date(),
        ...(settled && { result: { status: 'completed' as const, settledAt: new Date() } }),
        claimedByWakeup: false,
      },
    ]);

    const outcome = await waitForBackgroundTask({
      registry: backgroundTaskRegistry,
      ...ids,
      waitMs: 10_000,
      pendingCompletions,
    });

    expect(outcome).toBe('ready');
    expect(pendingCompletions?.list).toHaveBeenCalledTimes(2);
  });
});

describe('checkBackgroundTask waiting on a subagent', () => {
  it('returns the subagent result once it finishes', async () => {
    const ids = scope();
    const store = new InMemorySubagentTaskStore();
    const scopeId = `${ids.userId}:${ids.conversationId}`;
    let finish: (content: string) => void = () => undefined;
    const started = store.start({
      scopeId,
      idempotencyKey: 'wait-run:parent:subagent-call',
      parentRunId: 'wait-run',
      parentAgentId: 'parent',
      parentToolCallId: 'subagent-call',
      input: 'Research it.',
      subagentKind: 'agent',
      subagentType: 'researcher',
      run: () =>
        new Promise((resolve) => {
          finish = (content) => resolve({ content });
        }),
    });
    if (!started.accepted) {
      throw new Error('Expected subagent task to start.');
    }
    later(40, () => finish('subagent findings'));

    const startedAt = Date.now();
    const check = await checkBackgroundTask({
      registry: backgroundTaskRegistry,
      ...ids,
      args: { background_task_id: started.task.taskId, wait_s: 10 },
      subagentTasks: { store, scopeId },
    });

    expect(Date.now() - startedAt).toBeLessThan(3_000);
    const payload = JSON.parse(check.aborted ? '{}' : check.content);
    expect(payload).toMatchObject({
      background_task_id: started.task.taskId,
      status: 'completed',
      timed_out: false,
    });
    expect(JSON.stringify(payload)).toContain('subagent findings');
  });
});

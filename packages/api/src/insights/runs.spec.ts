import { runWithDetachedSubagentUsage } from '~/agents/subagentTaskContext';
import { REDIS_STREAM_INTERRUPTED } from '~/stream/redisOutage';
import { createAgentUsage } from './runs';

function turn() {
  const uses: { id: string; failed: boolean }[] = [];
  const usage = createAgentUsage((id, failed) => uses.push({ id, failed }));
  return { uses, usage };
}

it('counts active saved agents once through retries, handoffs and child calls', () => {
  const { usage, uses } = turn();
  const root = usage.callback('agent_root', false)!;
  const handoff = usage.callback('agent_other____1', false)!;
  const child = usage.callback('agent_child', true)!;
  usage.callback('agent_unused', false);
  root.handleChatModelStart({}, [], 'first');
  root.handleLLMError(new Error(), 'first');
  root.handleChatModelStart({}, [], 'retry');
  root.handleLLMEnd({}, 'retry');
  child.handleChatModelStart({}, [], 'child');
  child.handleLLMEnd({}, 'child');
  handoff.handleChatModelStart({}, [], 'next');
  handoff.handleLLMError(new Error(), 'next');
  expect(uses).toEqual([]);
  usage.finish(true);
  usage.finish(true);
  expect(uses).toEqual([
    { id: 'agent_root', failed: false },
    { id: 'agent_child', failed: false },
    { id: 'agent_other', failed: true },
  ]);
});

it('skips ephemeral, summary and unstarted calls and settles detached failures separately', async () => {
  const { usage, uses } = turn();
  usage.callback('openAI', false)?.handleChatModelStart({}, [], 'ephemeral');
  usage
    .callback('agent_root', false)
    ?.handleChatModelStart({}, [], 'summary', undefined, undefined, [], { summarization: true });
  await expect(
    runWithDetachedSubagentUsage([], async () => {
      const child = usage.callback('agent_background', true)!;
      child.handleChatModelStart({}, [], 'work');
      child.handleLLMEnd({}, 'work');
      usage.finish(true);
      expect(uses).toEqual([]);
      throw new Error('child failed after inference');
    }),
  ).rejects.toThrow('child failed');
  expect(uses).toEqual([{ id: 'agent_background', failed: true }]);
});

it.each([false, true])(
  'counts child tool failures after inference with detached execution %s',
  async (detached) => {
    const { usage, uses } = turn();
    const child = usage.callback('agent_child', true)!;
    async function invoke() {
      child.handleChatModelStart({}, [], 'work');
      child.handleLLMEnd({}, 'work');
      usage.children().handle('on_subagent_update', {
        runId: 'parent',
        subagentRunId: 'child',
        subagentType: 'worker',
        subagentAgentId: 'agent_child',
        phase: 'error',
        timestamp: new Date().toISOString(),
      });
    }
    if (detached) {
      await runWithDetachedSubagentUsage([], invoke);
    } else {
      await invoke();
    }
    usage.finish(false);
    expect(uses).toEqual([{ id: 'agent_child', failed: true }]);
  },
);

it('waits for all detached copies of an agent before reporting the outcome', async () => {
  const { usage, uses } = turn();
  const child = usage.callback('agent_background', true)!;
  const start = (id: string) => {
    child.handleChatModelStart({}, [], id);
    child.handleLLMEnd({}, id);
  };
  const first = runWithDetachedSubagentUsage([], async () => start('first'));
  const second = runWithDetachedSubagentUsage([], async () => {
    start('second');
    await first;
    expect(uses).toEqual([]);
    throw new Error('later failure');
  });
  usage.finish(false);
  await expect(second).rejects.toThrow('later failure');
  expect(uses).toEqual([{ id: 'agent_background', failed: true }]);
});

it.each([false, true])('retains sibling failures with detached execution %s', async (detached) => {
  const { usage, uses } = turn();
  const child = usage.callback('agent_child', true)!;
  async function invoke() {
    child.handleChatModelStart({}, [], 'first', 'left');
    child.handleChatModelStart({}, [], 'second', 'right');
    child.handleLLMError(new Error(), 'first');
    child.handleLLMEnd({}, 'second');
  }
  if (detached) {
    await runWithDetachedSubagentUsage([], invoke);
  } else {
    await invoke();
  }
  usage.finish(false);
  expect(uses).toEqual([{ id: 'agent_child', failed: true }]);
});

it('waits for inherited self-spawns and assigns a detached handoff error to the last member', async () => {
  const { usage, uses } = turn();
  const root = usage.callback('agent_root', false)!;
  root.handleChatModelStart({}, [], 'turn');
  root.handleLLMEnd({}, 'turn');
  await expect(
    runWithDetachedSubagentUsage([], async () => {
      root.handleChatModelStart({}, [], 'copy');
      root.handleLLMEnd({}, 'copy');
      const next = usage.callback('agent_next', true)!;
      next.handleChatModelStart({}, [], 'handoff');
      next.handleLLMEnd({}, 'handoff');
      usage.finish(false);
      expect(uses).toEqual([]);
      throw new Error('terminal failure');
    }),
  ).rejects.toThrow('terminal failure');
  expect(uses).toEqual([
    { id: 'agent_root', failed: false },
    { id: 'agent_next', failed: true },
  ]);
});

it('defers the result until a dispatched sibling has prepared and completed', async () => {
  const { usage, uses } = turn();
  const child = usage.callback('agent_waiting', true)!;
  const release = usage.hold();
  await runWithDetachedSubagentUsage([], async () => {
    child.handleChatModelStart({}, [], 'first');
    child.handleLLMEnd({}, 'first');
  });
  usage.finish(false);
  expect(uses).toEqual([]);
  await runWithDetachedSubagentUsage([], async () => {
    child.handleChatModelStart({}, [], 'late');
    child.handleLLMError(new Error(), 'late');
  });
  release();
  expect(uses).toEqual([{ id: 'agent_waiting', failed: true }]);
});

it('keeps a successful parallel member successful when its sibling fails', () => {
  const { usage, uses } = turn();
  const first = usage.callback('agent_left', false)!;
  const second = usage.callback('agent_right', false)!;
  first.handleChatModelStart({}, [], 'left');
  second.handleChatModelStart({}, [], 'right');
  second.handleLLMEnd({}, 'right');
  first.handleLLMError(new Error(), 'left');
  usage.finish(true);
  expect(uses).toEqual([
    { id: 'agent_left', failed: true },
    { id: 'agent_right', failed: false },
  ]);
});

it('accounts for descendants that start after a successful foreground invocation', async () => {
  const { usage, uses } = turn();
  const child = usage.callback('agent_nested', true)!;
  const release = usage.hold();
  child.handleChatModelStart({}, [], 'foreground');
  child.handleLLMEnd({}, 'foreground');
  usage.finish(false);
  expect(uses).toEqual([]);
  await runWithDetachedSubagentUsage([], async () => {
    const parent = usage.callback('agent_delegate', true)!;
    parent.handleChatModelStart({}, [], 'first');
    parent.handleLLMEnd({}, 'first');
    child.handleChatModelStart({}, [], 'nested');
    child.handleLLMError(new Error(), 'nested');
  });
  release();
  expect(uses).toEqual([
    { id: 'agent_nested', failed: true },
    { id: 'agent_delegate', failed: false },
  ]);
});

it('blames a failed run on its own agent, not on a remote one that it called', () => {
  const { usage, uses } = turn();
  usage.sdk('agent_root');
  usage.sdk('agent_remote', true);
  usage.finish(true);
  expect(uses).toEqual([
    { id: 'agent_root', failed: true },
    { id: 'agent_remote', failed: false },
  ]);
});

it('does not count user-stopped parent, foreground child or detached child as failed', async () => {
  const { usage, uses } = turn();
  const stop = new AbortController();
  const detachedStop = new AbortController();
  const root = usage.callback('agent_root', false, stop.signal)!;
  const child = usage.callback('agent_child', true, stop.signal)!;
  const detached = usage.callback('agent_bg', true, stop.signal)!;
  const children = usage.children(undefined, stop.signal);

  root.handleChatModelStart({}, [], 'root-1');
  root.handleLLMEnd({}, 'root-1');
  child.handleChatModelStart({}, [], 'child-1');
  stop.abort();
  child.handleLLMError(new DOMException('This operation was aborted', 'AbortError'), 'child-1');
  children.handle('on_subagent_update', {
    runId: 'parent',
    subagentRunId: 'child',
    subagentType: 'worker',
    subagentAgentId: 'agent_child',
    phase: 'error',
    data: { message: 'This operation was aborted' },
    timestamp: new Date().toISOString(),
  } as never);

  await expect(
    runWithDetachedSubagentUsage(
      [],
      async () => {
        detached.handleChatModelStart({}, [], 'bg-1');
        detachedStop.abort();
        throw new DOMException('This operation was aborted', 'AbortError');
      },
      detachedStop.signal,
    ),
  ).rejects.toThrow('aborted');

  usage.finish(false, true);
  expect(uses).toEqual([
    { id: 'agent_root', failed: false },
    { id: 'agent_child', failed: false },
    { id: 'agent_bg', failed: false },
  ]);
});

it('still counts a real failure in the same moment as a stop, a timeout and a Redis outage', async () => {
  // Real provider error racing a user stop
  {
    const { usage, uses } = turn();
    const stop = new AbortController();
    const root = usage.callback('agent_root', false, stop.signal)!;
    const child = usage.callback('agent_child', true, stop.signal)!;
    const children = usage.children(undefined, stop.signal);
    root.handleChatModelStart({}, [], 'r1');
    root.handleLLMEnd({}, 'r1');
    child.handleChatModelStart({}, [], 'c1');
    stop.abort();
    child.handleLLMError(new Error('Provider HTTP 500'), 'c1');
    children.handle('on_subagent_update', {
      runId: 'parent',
      subagentRunId: 'child',
      subagentType: 'worker',
      subagentAgentId: 'agent_child',
      phase: 'error',
      data: { message: 'Provider HTTP 500' },
      timestamp: new Date().toISOString(),
    } as never);
    usage.finish(false, true);
    expect(uses).toEqual([
      { id: 'agent_root', failed: false },
      { id: 'agent_child', failed: true },
    ]);
  }

  // Timeout abort (TimeoutError) counts as failed
  {
    const { usage, uses } = turn();
    const timeout = new DOMException('The operation timed out', 'TimeoutError');
    const signal = AbortSignal.abort(timeout);
    const root = usage.callback('agent_root', false, signal)!;
    root.handleChatModelStart({}, [], 'r1');
    root.handleLLMError(timeout, 'r1');
    usage.finish(true);
    expect(uses).toEqual([{ id: 'agent_root', failed: true }]);
  }

  // Redis outage counts as failed
  {
    const { usage, uses } = turn();
    const signal = AbortSignal.abort(REDIS_STREAM_INTERRUPTED);
    const root = usage.callback('agent_root', false, signal)!;
    root.handleChatModelStart({}, [], 'r1');
    root.handleLLMError(REDIS_STREAM_INTERRUPTED, 'r1');
    usage.finish(true);
    expect(uses).toEqual([{ id: 'agent_root', failed: true }]);
  }
});

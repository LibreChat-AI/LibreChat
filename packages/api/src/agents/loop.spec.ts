import type { RunLoop } from './loop';
import { REDIS_STREAM_INTERRUPTED } from '~/stream/redisOutage';
import { createRunLoop } from './loop';

type Graph = Parameters<typeof createRunLoop>[0];

const built: Partial<RunLoop['run']> = { id: 'run-1' };

function setup(controller = new AbortController()) {
  const calls: string[] = [];
  const finish = jest.fn((failed: boolean, stopped?: boolean) => {
    let status = 'finished';
    if (failed) status = 'failed';
    else if (stopped) status = 'stopped';
    calls.push(`agents ${status}`);
  });
  const graph = {
    runId: 'run-1',
    agents: [],
    signal: controller.signal,
    agentUsage: { callback: jest.fn(), finish },
  } as unknown as Graph;
  const createRun = jest.fn(async () => built as RunLoop['run']);
  const settle = jest.fn((outcome: string) => {
    calls.push(`settled ${outcome}`);
  });
  return { calls, graph, createRun, settle, controller };
}

describe('createRunLoop', () => {
  it('hands over the built run before it starts', async () => {
    const { graph, createRun, calls } = setup();
    const loop = await createRunLoop(graph, { createRun });

    expect(createRun).toHaveBeenCalledWith(graph);
    expect(loop.run).toBe(built);
    expect(calls).toEqual([]);

    const start = jest.fn(async () => undefined);
    await loop.execute(start);
    expect(start).toHaveBeenCalledWith(built, undefined);
    expect(calls).toEqual(['agents finished']);
  });

  it.each([
    ['completed', false, undefined, 'agents finished'],
    ['failed', false, new Error('provider down'), 'agents failed'],
    ['stopped', true, new Error('aborted'), 'agents stopped'],
  ] as const)('settles a %s run once, after its agents', async (outcome, stops, error, counted) => {
    const { graph, createRun, settle, calls, controller } = setup();
    graph.rater = { rate: jest.fn(), finish: jest.fn() };
    const { execute } = await createRunLoop(graph, { createRun });
    const ended = execute(async () => {
      if (stops) controller.abort();
      if (error) throw error;
    }, settle);

    await expect(ended.catch((failure) => failure)).resolves.toBe(error);
    expect(calls).toEqual([counted, `settled ${outcome}`]);
    expect(graph.rater.finish).toHaveBeenCalledWith(stops);
  });

  it('keeps real failures, time limits and Redis interruptions marked as failed even when aborted', async () => {
    // Real failure racing a user stop
    {
      const { graph, createRun, settle, calls, controller } = setup();
      const { execute } = await createRunLoop(graph, { createRun });
      const error = new Error('provider down');
      await expect(
        execute(async () => {
          controller.abort();
          throw error;
        }, settle),
      ).rejects.toBe(error);
      expect(calls).toEqual(['agents failed', 'settled failed']);
    }

    // Time limit abort (TimeoutError)
    {
      const { graph, createRun, settle, calls, controller } = setup();
      const { execute } = await createRunLoop(graph, { createRun });
      const timeout = new DOMException('The operation timed out', 'TimeoutError');
      await expect(
        execute(async () => {
          controller.abort(timeout);
          throw timeout;
        }, settle),
      ).rejects.toBe(timeout);
      expect(calls).toEqual(['agents failed', 'settled failed']);
    }

    // Redis outage interruption
    {
      const { graph, createRun, settle, calls, controller } = setup();
      const { execute } = await createRunLoop(graph, { createRun });
      await expect(
        execute(async () => {
          controller.abort(REDIS_STREAM_INTERRUPTED);
          throw REDIS_STREAM_INTERRUPTED;
        }, settle),
      ).rejects.toBe(REDIS_STREAM_INTERRUPTED);
      expect(calls).toEqual(['agents failed', 'settled failed']);
    }
  });

  it('does not wait for what a caller does to settle', async () => {
    const { graph, createRun } = setup();
    const { execute } = await createRunLoop(graph, { createRun });
    const settle = jest.fn(() => new Promise<void>(() => undefined));

    await expect(execute(async () => undefined, settle)).resolves.toBeUndefined();
    expect(settle).toHaveBeenCalledTimes(1);
  });

  it('fails when no graph could be built', async () => {
    const { graph } = setup();
    const createRun = jest.fn(async () => null as unknown as RunLoop['run']);
    await expect(createRunLoop(graph, { createRun })).rejects.toThrow('Failed to create agent run');
  });
});

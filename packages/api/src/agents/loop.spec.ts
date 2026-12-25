import type { RunLoop } from './loop';
import { createRunLoop } from './loop';

type Graph = Parameters<typeof createRunLoop>[0];

const built: Partial<RunLoop['run']> = { id: 'run-1' };

function setup(controller = new AbortController()) {
  const calls: string[] = [];
  const finish = jest.fn((failed: boolean) => {
    calls.push(`agents ${failed ? 'failed' : 'finished'}`);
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
    expect(start).toHaveBeenCalledWith(built);
    expect(calls).toEqual(['agents finished']);
  });

  it.each([
    ['completed', false, undefined, 'agents finished'],
    ['failed', false, new Error('provider down'), 'agents failed'],
    ['stopped', true, new Error('aborted'), 'agents failed'],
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

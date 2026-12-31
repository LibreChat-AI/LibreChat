import { isRunStopError } from '~/insights/stop';
import { createRun } from './run';

type Graph = Parameters<typeof createRun>[0];
type Run = Awaited<ReturnType<typeof createRun>>;

/** How a run ended. One that paused for an approval counts as completed. */
export type RunOutcome = 'completed' | 'failed' | 'stopped';

export interface RunLoop {
  /** The built graph, before anything has run. */
  run: Run;
  /**
   * Starts or resumes the run and waits for its end. `settle` is called once, however it ended,
   * after the agents that ran are counted. An error of the run still reaches the caller.
   */
  execute: (
    start: (run: Run) => Promise<unknown>,
    settle?: (outcome: RunOutcome) => void,
  ) => Promise<void>;
}

/**
 * Builds and runs the graph of every prepared agent run. What to run, how to start it and what to
 * do with its answer is up to the caller.
 */
export async function createRunLoop(
  graph: Graph,
  helpers: { createRun: typeof createRun } = { createRun },
): Promise<RunLoop> {
  const run = await helpers.createRun(graph);
  if (!run) {
    throw new Error('Failed to create agent run');
  }
  return {
    run,
    execute: async (start, settle) => {
      let outcome: RunOutcome = 'failed';
      try {
        await start(run);
        outcome = 'completed';
      } catch (error) {
        if (isRunStopError(error, graph.signal)) {
          outcome = 'stopped';
        }
        throw error;
      } finally {
        graph.agentUsage?.finish(outcome === 'failed', outcome === 'stopped');
        graph.rater?.finish(outcome === 'stopped');
        settle?.(outcome);
      }
    },
  };
}

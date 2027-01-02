import { isRunStopError } from '~/insights/stop';
import { createRun } from './run';

export type RunGraph = Parameters<typeof createRun>[0];
type Run = Awaited<ReturnType<typeof createRun>>;

/**
 * Another graph for the same run. It is asked before the start, and once more with the error if
 * the run fails. Undefined keeps the graph, or the error.
 */
export type ReviseRun = (graph: RunGraph, error?: unknown) => Promise<RunGraph | undefined>;

interface RunHelpers {
  createRun?: typeof createRun;
  revise?: ReviseRun;
}

/** How a run ended. One that paused for an approval counts as completed. */
export type RunOutcome = 'completed' | 'failed' | 'stopped';

export interface RunLoop {
  /** The built graph, before anything has run. `start` gets another if this one was revised. */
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
  graph: RunGraph,
  { createRun: create = createRun, revise }: RunHelpers = {},
): Promise<RunLoop> {
  const build = async (input: RunGraph): Promise<Run> => {
    const built = await create(input);
    if (!built) {
      throw new Error('Failed to create agent run');
    }
    return built;
  };
  const revised = revise && (await revise(graph));
  const run = await build(revised ?? graph);
  return {
    run,
    execute: async (start, settle) => {
      let outcome: RunOutcome = 'failed';
      try {
        await start(run).catch(async (error: unknown) => {
          const second = revised ? undefined : await revise?.(graph, error);
          if (!second) throw error;
          await start(await build(second));
        });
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

import type { HookRegistry } from '@librechat/agents';
import { detachOnAbort } from '~/utils/promises';
import { isRunStopError } from '~/insights/stop';
import { createRun } from './run';

export type RunGraph = Parameters<typeof createRun>[0];
type Run = Awaited<ReturnType<typeof createRun>>;

export interface RunRevision {
  /**
   * Another graph for the same run. It is asked before the start, and once more with the error if
   * the run fails. Undefined keeps the graph, or the error. `hooks` are those of the built run.
   */
  revise: (
    graph: RunGraph,
    hooks: HookRegistry | undefined,
    error?: unknown,
  ) => Promise<RunGraph | undefined>;
  /** Told of a run that takes over from one that has started. */
  follow: (run: Run) => void;
}

interface RunHelpers extends Partial<RunRevision> {
  createRun?: typeof createRun;
}

/** How a run ended. One that paused for an approval counts as completed. */
export type RunOutcome = 'completed' | 'failed' | 'stopped';

export interface RunLoop {
  /** The built graph, or the one that took over from it. */
  run: Run;
  /**
   * Starts or resumes the run and waits for its end. `start` also gets the messages of a graph that
   * took the place of the one given. `settle` is called once, however it ended, after the agents
   * that ran are counted. An error of the run still reaches the caller.
   */
  execute: (
    start: (run: Run, messages?: RunGraph['messages']) => Promise<unknown>,
    settle?: (outcome: RunOutcome) => void,
  ) => Promise<void>;
}

/**
 * Builds and runs the graph of every prepared agent run. What to run, how to start it and what to
 * do with its answer is up to the caller.
 */
export async function createRunLoop(
  graph: RunGraph,
  { createRun: create = createRun, revise, follow }: RunHelpers = {},
): Promise<RunLoop> {
  const build = async (input: RunGraph): Promise<Run> => {
    const built = await create(input);
    if (!built) {
      throw new Error('Failed to create agent run');
    }
    return built;
  };
  const { signal } = graph;
  const first = await build(graph);
  /** Read now, because a run that ends lets go of them. */
  const hooks = first.Graph?.hookRegistry;
  let revised: RunGraph | undefined;
  /** A stop ends the wait at once, and nothing starts after it. */
  const replace = async (error?: unknown): Promise<Run | undefined> => {
    revised = await detachOnAbort(revise?.(graph, hooks, error), signal);
    const run = revised && (await build(revised));
    signal?.throwIfAborted();
    return run;
  };
  const known = revise && (await replace());
  const loop: RunLoop = {
    run: known ?? first,
    execute: async (start, settle) => {
      let outcome: RunOutcome = 'failed';
      try {
        await start(loop.run, revised?.messages).catch(async (error: unknown) => {
          const second = known || signal?.aborted ? undefined : await replace(error);
          if (!second) throw error;
          loop.run = second;
          follow?.(second);
          await start(second, revised?.messages);
        });
        outcome = 'completed';
      } catch (error) {
        if (isRunStopError(error, signal)) {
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
  return loop;
}

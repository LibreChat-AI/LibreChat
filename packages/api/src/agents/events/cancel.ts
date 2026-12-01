import { logger, runAsSystem, tenantStorage } from '@librechat/data-schemas';
import type { TriggerRuns } from '@librechat/data-schemas';
import type { Connection } from 'librechat-data-provider';
import type { StopGenerationDeps, StopGenerationInput, StopGenerationResult } from '~/agents/stop';
import type { EventsConfigSource } from './settings';
import type { Occurrence } from './occurrence';
import type { Source } from './provider';
import { getSafeErrorMetadata } from '~/utils/errors';
import { stopGeneration } from '~/agents/stop';
import { itemKey } from './item';

/** What an item that was asked to stop is told once its running turn has ended. */
export const STOPPED_REPLY = 'Stopped.';

/** How a stop went: how many running turns it ended, and how many it found already over. */
export interface Cancelled {
  stopped: number;
  /** Turns already over, gone, or held by another stop: nothing was left to end. */
  over: number;
  /** Turns whose stop could not be done; the run's own end answers the item instead. */
  failed: number;
}

export interface CancelDeps {
  runs: Pick<TriggerRuns, 'stopping' | 'stopped'>;
  /** The generation job store: the job a run's conversation runs in now. */
  jobs: StopGenerationDeps['jobs'];
  /** What stopping a generation saves and prunes with, as the chat route's Stop does. */
  stop: Omit<StopGenerationDeps, 'jobs'>;
  getAppConfig: (options: { baseOnly: true }) => Promise<
    | (EventsConfigSource & {
        endpoints?: { agents?: StopGenerationInput['agents'] };
        interfaceConfig?: StopGenerationInput['interfaceConfig'];
      })
    | null
    | undefined
  >;
  /** Stops one generation; `stopGeneration` unless a test stands in. */
  stopGeneration?: (
    input: StopGenerationInput,
    deps: StopGenerationDeps,
  ) => Promise<StopGenerationResult>;
}

/**
 * Ends the running turns of an item a person asked to stop, such as a Linear agent session, as
 * each run's owner would with Stop in the chat: the partial answer is saved and the generation
 * ends. Each run's reply is claimed first, so its own end posts nothing more, and the item is
 * then told it stopped. Never throws: a stop that cannot be done is counted and logged by code.
 */
export function createCancel(
  deps: CancelDeps,
): (connection: Connection, occurrence: Occurrence, source: Source) => Promise<Cancelled> {
  const stop = deps.stopGeneration ?? stopGeneration;
  return async (connection, occurrence, source) => {
    const item = itemKey(occurrence.item);
    const done: Cancelled = { stopped: 0, over: 0, failed: 0 };
    const config = await deps.getAppConfig({ baseOnly: true });
    // A delivery carries no tenant; the runs are found by the item, whichever tenant holds them.
    const running = await runAsSystem(() => deps.runs.stopping(item));
    for (const run of running) {
      // Only a generation that is over confirms the stop; anything else hands the run back.
      let over = false;
      try {
        const job =
          run.conversationId != null ? await deps.jobs.getJob(run.conversationId) : undefined;
        if (job == null || run.conversationId == null) {
          done.over += 1;
          over = true;
          continue;
        }
        const user = { id: run.owner, ...(run.tenantId != null && { tenantId: run.tenantId }) };
        const input: StopGenerationInput = {
          streamId: run.conversationId,
          job,
          user,
          ...(run.jobCreatedAt != null && { generationCreatedAt: run.jobCreatedAt.getTime() }),
          ...(config?.endpoints?.agents != null && { agents: config.endpoints.agents }),
          ...(config?.interfaceConfig != null && { interfaceConfig: config.interfaceConfig }),
        };
        const stopping = () => stop(input, { ...deps.stop, jobs: deps.jobs });
        // Stopped as the owner, in the owner's tenant, as their own Stop would.
        const result =
          run.tenantId != null
            ? await tenantStorage.run({ tenantId: run.tenantId }, stopping)
            : await stopping();
        if (result.ok) {
          done.stopped += 1;
          over = true;
        } else if (
          result.error.code === 'already_settled' ||
          result.error.code === 'job_not_found'
        ) {
          done.over += 1;
          over = true;
        } else {
          done.failed += 1;
          logger.warn(`[events] a stopped item's run could not be stopped: ${result.error.code}`);
        }
      } catch (error) {
        done.failed += 1;
        logger.warn(
          "[events] a stopped item's run could not be stopped",
          getSafeErrorMetadata(error),
        );
      } finally {
        await runAsSystem(() => deps.runs.stopped(run.ref, over ? 'stopped' : 'released')).catch(
          () => undefined,
        );
      }
    }
    // A run that could not be stopped still runs, and answers the item when it ends.
    if (done.failed > 0) return done;
    // The item is told it stopped, whether a turn was running or not: it asked, and is answered.
    const posted = await source.reply
      ?.post(
        String(connection.installation),
        { item },
        STOPPED_REPLY,
        `${item}@stop:${occurrence.occurredAt}`,
        'answer',
      )
      .catch(() => undefined);
    if (posted != null && !posted.ok)
      logger.warn(`[events] a stopped item could not be told so: ${posted.code}`);
    return done;
  };
}

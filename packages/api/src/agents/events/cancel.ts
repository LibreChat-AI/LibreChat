import { logger, runAsSystem, tenantStorage } from '@librechat/data-schemas';
import type { TriggerRuns } from '@librechat/data-schemas';
import type { Connection } from 'librechat-data-provider';
import type { StopGenerationDeps, StopGenerationInput, StopGenerationResult } from '~/agents/stop';
import type { EventsConfigSource } from './settings';
import type { Occurrence } from './occurrence';
import type { Source } from './provider';
import { getSafeErrorMetadata } from '~/utils/errors';
import { stopGeneration } from '~/agents/stop';
import { STOPPED_REPLY } from './reply';
import { itemKey } from './item';

/** How a stop went: how many running turns it ended, and how many it found already over. */
export interface Cancelled {
  stopped: number;
  /** Turns already over, gone, or held by another stop: nothing was left to end. */
  over: number;
  /** Turns whose stop could not be done; the run's own end answers the item instead. */
  failed: number;
}

export interface CancelDeps {
  runs: Pick<TriggerRuns, 'requestStop'>;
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
 * ends. The runs are flagged first, in one update, and nothing else is held: each run's own
 * end posts its reply once, as always, and says it stopped, also when this stop could not end
 * it or the process died before it did. With no turn running, the item is told it stopped here,
 * unless it was already answered. Never throws: a stop that cannot be done is logged by code.
 */
export function createCancel(
  deps: CancelDeps,
): (connection: Connection, occurrence: Occurrence, source: Source) => Promise<Cancelled> {
  const stop = deps.stopGeneration ?? stopGeneration;
  return async (connection, occurrence, source) => {
    const item = itemKey(occurrence.item);
    const done: Cancelled = { stopped: 0, over: 0, failed: 0 };
    // A delivery carries no tenant; the runs are found by the item, whichever tenant holds them.
    const { running, answered } = await runAsSystem(() => deps.runs.requestStop(item));
    if (running.length === 0) {
      if (!answered) {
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
      }
      return done;
    }
    const config = await deps.getAppConfig({ baseOnly: true });
    for (const run of running) {
      try {
        const job =
          run.conversationId != null ? await deps.jobs.getJob(run.conversationId) : undefined;
        if (job == null || run.conversationId == null) {
          done.over += 1;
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
        if (result.ok) done.stopped += 1;
        else if (result.error.code === 'already_settled' || result.error.code === 'job_not_found')
          done.over += 1;
        else {
          done.failed += 1;
          logger.warn(`[events] a stopped item's run could not be stopped: ${result.error.code}`);
        }
      } catch (error) {
        done.failed += 1;
        logger.warn(
          "[events] a stopped item's run could not be stopped",
          getSafeErrorMetadata(error),
        );
      }
    }
    return done;
  };
}

import { createHash } from 'node:crypto';
import { logger, runAsSystem, tenantStorage } from '@librechat/data-schemas';
import type {
  AgentTriggerDeliveryMethods,
  EventStops,
  Subscriptions,
  TriggerRuns,
} from '@librechat/data-schemas';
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
  /** Deliveries about the item that had not begun a run: put on record as stopped instead. */
  withdrawn: number;
  stopped: number;
  /** Turns already over, gone, or held by another stop: nothing was left to end. */
  over: number;
  /** Turns whose stop could not be done; the run's own end answers the item instead. */
  failed: number;
}

export interface CancelDeps {
  receipts: Pick<EventStops, 'record' | 'applied'>;
  subjects: Subscriptions['stopSubjects'];
  runs: Pick<TriggerRuns, 'requestStop' | 'skip' | 'settled'>;
  /** The trigger store's deliveries about an item that have not begun a run. */
  queued: AgentTriggerDeliveryMethods['listAgentEventItemDeliveries'];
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
 * Ends the turns of an item a person asked to stop, such as a Linear agent session, as each
 * run's owner would with Stop in the chat: the partial answer is saved and the generation ends.
 *
 * A delivery about the item from before the stop that has not begun its run is put on record
 * first, as a run refused because it was stopped: the row is the delivery's, so when a worker
 * comes to begin it, the run is already on record and never starts. Then the running runs are
 * flagged, in one update, and nothing else is held: each run's own end posts its reply once, as
 * always, and says it stopped, also when this stop could not end it or the process died before
 * it did. A run that began between the two is either on record before its delivery's row was
 * written, and so flagged, or finds that row and never starts.
 *
 * With no turn running, the item is told it stopped here: when a delivery was withdrawn, or
 * unless it was already answered. Storage failures leave the receipt open for redelivery.
 */
export function createCancel(
  deps: CancelDeps,
): (
  connection: Connection,
  occurrence: Occurrence,
  source: Source,
  delivery: { identity: string; expiresAt: Date },
) => Promise<Cancelled> {
  const stop = deps.stopGeneration ?? stopGeneration;
  return async (connection, occurrence, source, delivery) => {
    const item = itemKey(occurrence.item);
    const done: Cancelled = { withdrawn: 0, stopped: 0, over: 0, failed: 0 };
    const key = createHash('sha256')
      .update(JSON.stringify([connection.id, connection.tenantId ?? null, item, delivery.identity]))
      .digest('hex');
    const receipt = await deps.receipts.record(
      connection,
      key,
      item,
      occurrence.occurredAt,
      delivery.expiresAt,
    );
    if (receipt.applied) return done;
    const scope = {
      subjects: await deps.subjects(connection),
      ...(connection.tenantId != null && { tenantId: connection.tenantId }),
      item,
      cutoff: receipt.cutoff,
    };
    const queued = await deps.queued(scope);
    for (const delivery of queued) {
      const ref = {
        subject: { kind: 'subscription' as const, id: delivery.subscription },
        delivery: { key: delivery.deliveryKey, event: { occurredAt: delivery.occurredAt } },
      };
      const withdraw = async () => {
        const written = await deps.runs.skip(ref, {
          user: delivery.user as never,
          ...(delivery.tenantId != null && { tenantId: delivery.tenantId }),
          ...(delivery.revision != null && { configRevision: delivery.revision }),
          status: 'refused',
          error: 'stopped',
          stopItem: item,
        });
        if (written != null && 'conflict' in written) {
          throw new Error('Subscription run store is not ready');
        }
        if (written == null) return false;
        // Nothing of the subscription's own is owed for a run that never was.
        await deps.runs.settled(ref);
        return true;
      };
      const withdrawn = connection.tenantId
        ? await tenantStorage.run({ tenantId: connection.tenantId }, withdraw)
        : await runAsSystem(withdraw);
      if (withdrawn) done.withdrawn += 1;
    }
    const { running, answered } = await deps.runs.requestStop(scope);
    if (running.length === 0) {
      await deps.receipts.applied(connection, key);
      if (!answered || done.withdrawn > 0) {
        void source.reply
          ?.post(connection.installation, { item }, STOPPED_REPLY, key, 'answer')
          .then((posted) => {
            if (!posted.ok)
              logger.warn(`[events] a stopped item could not be told so: ${posted.code}`);
          })
          .catch((error: unknown) => {
            logger.warn(
              '[events] a stopped item could not be told so',
              getSafeErrorMetadata(error),
            );
          });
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
        const epoch = run.jobCreatedAt?.getTime();
        if (epoch == null) {
          // Legacy rows can identify their delivery, but not a newer turn in the same chat.
          const trigger = job.metadata?.trigger;
          if (
            trigger?.subject?.kind !== 'subscription' ||
            trigger.subject.id !== run.ref.subject.id ||
            trigger.delivery?.key == null ||
            trigger.delivery.key !== run.ref.delivery.key ||
            trigger.delivery.event.occurredAt !== run.ref.delivery.event.occurredAt
          ) {
            done.over += 1;
            continue;
          }
        }
        const user = { id: run.owner, ...(run.tenantId != null && { tenantId: run.tenantId }) };
        const input: StopGenerationInput = {
          streamId: run.conversationId,
          job,
          user,
          generationCreatedAt: epoch ?? job.createdAt,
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
        else if (
          result.error.code === 'already_settled' ||
          result.error.code === 'job_not_found' ||
          result.error.code === 'run_replaced'
        )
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
    if (done.failed > 0) throw new Error('A Stop could not be applied');
    await deps.receipts.applied(connection, key);
    return done;
  };
}

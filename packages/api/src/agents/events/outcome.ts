import { logger } from '@librechat/data-schemas';
import type {
  AgentTriggerRunStatus,
  AgentTriggerDeliveryMethods,
  AgentTriggerRunState,
  AppConfig,
} from '@librechat/data-schemas';
import type { SubscriptionReconciler } from './reconcile';
import type { JobSource } from './subject';
import { createSubscriptionReconciler } from './reconcile';
import { isTopologySafeToArm } from '~/schedules/topology';
import { getSafeErrorMetadata } from '~/utils/errors';
import { runSettings } from './settings';

/** Open runs one sweep looks at, at most. */
const PASS_LIMIT = 50;

/** Where a run's generation left it when no turn reported how it went. */
const LEFT: Readonly<Record<string, { status: AgentTriggerRunStatus; reason?: string }>> = {
  requires_action: { status: 'paused' },
  complete: { status: 'succeeded' },
  error: { status: 'failed', reason: 'run_failed' },
  aborted: { status: 'cancelled', reason: 'interrupted' },
};

export interface DeliveryRunsDeps {
  record: AgentTriggerDeliveryMethods['recordAgentTriggerRun'];
  listOpen: AgentTriggerDeliveryMethods['listOpenAgentTriggerRuns'];
  touch: AgentTriggerDeliveryMethods['touchAgentTriggerRun'];
  jobs: JobSource;
  /** The deployment's settings. A run unreported for `endpoints.agents.events.runs.staleMinutes`,
   *  as for a subscription's runs, has its generation read by the sweep. */
  getAppConfig: (options: { baseOnly: true }) => Promise<AppConfig | undefined>;
  now?: () => Date;
}

/** The runs deliveries a key posted have started, as `GET /events/:id` reports them. */
export interface DeliveryRuns {
  /**
   * Records where the run a delivery started stands. Never throws: a run is never failed or
   * held for its report, and one left open is finished by the sweep.
   */
  record(deliveryKey: string, status: AgentTriggerRunStatus, reason?: string): Promise<void>;
  /** Finishes open runs whose generation ended or went without a report; answers how many. */
  sweep(): Promise<number>;
  /** How long a pass waits for the next, from the stale age. */
  bounds(): Promise<{ staleMs: number }>;
}

export function createDeliveryRuns(deps: DeliveryRunsDeps): DeliveryRuns {
  const now = deps.now ?? (() => new Date());
  const staleMs = async (): Promise<number> =>
    runSettings((await deps.getAppConfig({ baseOnly: true }))?.endpoints?.agents?.events).staleMs;

  async function record(
    deliveryKey: string,
    status: AgentTriggerRunStatus,
    reason?: string,
  ): Promise<void> {
    try {
      await deps.record({ deliveryKey, status, ...(reason ? { reason } : {}), at: now() });
    } catch (error) {
      logger.error('[agents] could not record how an event run went', getSafeErrorMetadata(error));
    }
  }

  /** How an open run stands by its own generation; nothing while it is still running. */
  async function left(
    run: AgentTriggerRunState,
  ): Promise<{ status: AgentTriggerRunStatus; reason?: string } | undefined> {
    const job = await deps.jobs.getJobStore()?.getJob(run.conversationId);
    const own =
      job != null && (run.generationCreatedAt == null || job.createdAt === run.generationCreatedAt);
    if (own && job.status === 'running') return undefined;
    if (own && LEFT[job.status] != null) return LEFT[job.status];
    // Gone, or replaced by a later generation: nothing says how this run went. One that was
    // waiting for its owner was not answered in time.
    return run.status === 'paused'
      ? { status: 'cancelled', reason: 'approval_expired' }
      : { status: 'cancelled', reason: 'interrupted' };
  }

  async function sweep(): Promise<number> {
    const before = new Date(now().getTime() - (await staleMs()));
    const open = await deps.listOpen(before, PASS_LIMIT);
    let finished = 0;
    for (const { deliveryKey, run } of open) {
      try {
        const outcome = await left(run);
        if (outcome == null || outcome.status === run.status) {
          await deps.touch(deliveryKey, now());
          continue;
        }
        const written = await deps.record({ deliveryKey, ...outcome, at: now() });
        if (written && outcome.status !== 'paused') finished++;
      } catch (error) {
        // One run that cannot be read now is left for the next pass; the rest go on.
        logger.warn('[agents] an event run could not be swept', getSafeErrorMetadata(error));
      }
    }
    return finished;
  }

  return {
    record,
    sweep,
    bounds: async () => ({ staleMs: await staleMs() }),
  };
}

/**
 * The loop that finishes event runs nobody reported, on a process that can see every
 * replica's generations. `initialize` starts it and `stop` ends it.
 */
export function createDeliveryRunReconciler(
  runs: Pick<DeliveryRuns, 'sweep' | 'bounds'>,
  canArm: () => boolean = isTopologySafeToArm,
): SubscriptionReconciler {
  return createSubscriptionReconciler({ reconcile: runs.sweep, bounds: runs.bounds }, canArm, {
    source: 'trigger',
    runs: 'event run',
  });
}

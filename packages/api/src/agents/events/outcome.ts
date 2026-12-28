import { logger } from '@librechat/data-schemas';
import type {
  AgentTriggerRunStatus,
  AgentTriggerDeliveryMethods,
  AgentTriggerRunState,
  AppConfig,
} from '@librechat/data-schemas';
import type { ScheduleMCPOutcome } from 'librechat-data-provider';
import type { SubscriptionReconciler } from './reconcile';
import type { JobSource } from './subject';
import { APPROVAL_EXPIRED_ERROR } from '~/stream/interfaces/IJobStore';
import { createSubscriptionReconciler } from './reconcile';
import { isTopologySafeToArm } from '~/schedules/topology';
import { getSafeErrorMetadata } from '~/utils/errors';
import { runSettings } from './settings';

/** Where a run's generation left it when no turn reported how it went. */
const LEFT: Readonly<Record<string, { status: AgentTriggerRunStatus; reason?: string }>> = {
  requires_action: { status: 'paused' },
  complete: { status: 'succeeded' },
  error: { status: 'failed', reason: 'run_failed' },
  aborted: { status: 'cancelled', reason: 'interrupted' },
};

export interface DeliveryRunsDeps {
  record: AgentTriggerDeliveryMethods['recordAgentTriggerRun'];
  resume: AgentTriggerDeliveryMethods['resumeAgentTriggerRun'];
  listOpen: AgentTriggerDeliveryMethods['listOpenAgentTriggerRuns'];
  touch: AgentTriggerDeliveryMethods['touchAgentTriggerRun'];
  jobs: JobSource;
  /** The deployment's settings. A run unreported for `endpoints.agents.events.runs.staleMinutes`,
   *  as for a subscription's runs, has its generation read by the sweep. */
  getAppConfig: (options: { baseOnly: true }) => Promise<Pick<AppConfig, 'endpoints'> | undefined>;
  now?: () => Date;
}

/** Where a run stands, as one of its turns reports it. */
export interface DeliveryRunReport {
  deliveryKey: string;
  status: AgentTriggerRunStatus;
  reason?: string;
  /** The run's conversation and generation, which start its record if the turn ended before
   *  the queue recorded the run it admitted. */
  conversationId?: string;
  generationCreatedAt?: number;
  /** The resumes the reporting turn follows; a pause from an earlier turn is not written. */
  turn?: number;
  /** The MCP servers the turn went without, or was refused for; empty when every one loaded. */
  mcp?: ScheduleMCPOutcome[];
  /** Settle only while the run is still `running`, matching this generation when recorded. */
  onlyStarted?: boolean;
}

/** The runs deliveries a key posted have started, as `GET /events/:id` reports them. */
export interface DeliveryRuns {
  /**
   * Records where the run a delivery started stands. Never throws: a run is never failed or
   * held for its report, and one left open is finished by the sweep.
   */
  record(report: DeliveryRunReport): Promise<void>;
  /**
   * Records the run as resumed, on its next turn, and answers that turn. Never throws: a run
   * that could not be marked answers nothing, and its turn reports as the first.
   */
  resume(deliveryKey: string): Promise<number | undefined>;
  /** Finishes open runs whose generation ended or went without a report; answers how many. */
  sweep(): Promise<number>;
  /** How long a pass waits for the next, from the stale age. */
  bounds(): Promise<{ staleMs: number }>;
}

export function createDeliveryRuns(deps: DeliveryRunsDeps): DeliveryRuns {
  const now = deps.now ?? (() => new Date());
  const settings = async () =>
    runSettings((await deps.getAppConfig({ baseOnly: true }))?.endpoints?.agents?.events);
  const staleMs = async (): Promise<number> => (await settings()).staleMs;

  async function record({ reason, ...report }: DeliveryRunReport): Promise<void> {
    try {
      await deps.record({ ...report, ...(reason ? { reason } : {}), at: now() });
    } catch (error) {
      logger.error('[agents] could not record how an event run went', getSafeErrorMetadata(error));
    }
  }

  async function resume(deliveryKey: string): Promise<number | undefined> {
    try {
      return await deps.resume(deliveryKey);
    } catch (error) {
      logger.error('[agents] could not record an event run resumed', getSafeErrorMetadata(error));
      return undefined;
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
    // Expiring an approval aborts its generation, which is kept a while marked so.
    if (own && job.status === 'aborted' && job.error === APPROVAL_EXPIRED_ERROR)
      return { status: 'cancelled', reason: 'approval_expired' };
    if (own && LEFT[job.status] != null) return LEFT[job.status];
    // Gone, or replaced by a later generation: nothing says how this run went. One that was
    // waiting for its owner was not answered in time.
    return run.status === 'paused'
      ? { status: 'cancelled', reason: 'approval_expired' }
      : { status: 'cancelled', reason: 'interrupted' };
  }

  async function sweep(): Promise<number> {
    const { staleMs: stale, sweepBatch } = await settings();
    const open = await deps.listOpen(new Date(now().getTime() - stale), sweepBatch);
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
    resume,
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

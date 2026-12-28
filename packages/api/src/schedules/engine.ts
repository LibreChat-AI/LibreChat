import { logger, runAsSystem } from '@librechat/data-schemas';
import { projectScheduleMCPReceipt, readScheduleMCPReceipts } from 'librechat-data-provider';
import type {
  ISchedule,
  IScheduleRun,
  PendingMissedRun,
  PassedOccurrence,
} from '@librechat/data-schemas';
import type { RunMissedReason, RunRefusedReason } from 'librechat-data-provider';
import type { ScheduleEngineDeps, ScheduleLimits, JobState } from './types';
import type { Waiting } from '~/agents/limits/turn';
import { hasEnd, onceAt, isPastEnd, computeNextRunAt, SCHEDULE_JITTER_WINDOW_MS } from './cadence';
import { hasAbortInFlight, hasResumeHandoffInFlight, retainedOutcome } from './types';
import { isShutdownInProgress, registerShutdownTask } from '~/app/shutdown';
import { fireSchedule, BALANCE_SKIP_DISABLE_THRESHOLD } from './fire';
import { withDetachedTelemetry } from '~/protection/detached';
import { cancelUnstartedFixedOccurrence } from './occurrence';
import { lostAccess } from '~/agents/triggers/refused';
import { START_EXPIRED } from '~/agents/triggers/wait';
import { byTurn } from '~/agents/limits/turn';
import { ON_TIME_MS } from './wait';

const TICK_MS = 30_000;
const TICK_JITTER_MS = 2_000;
const LEASE_MS = 5 * 60_000;
const RECONCILE_MIN_RUN_AGE_MS = 2 * 60_000;
const ORPHAN_RUN_AGE_MS = 30 * 60_000;
const ABANDONED_PAUSE_AGE_MS = 25 * 60 * 60_000;
const RECONCILE_BATCH = 100;
/** The most occurrences one pass gives up for lateness. */
const EXPIRY_BATCH = 100;
/** The most waiting occurrences one pass reads to tell whose turn it is. */
const LINE_LIMIT = 1000;
/** An admission that takes longer, such as a slow MCP check, no longer holds others back. Not a
 *  setting: it ends and refuses nothing, and the places themselves stay limited in the database. */
const SLOW_ADMISSION_MS = 2_000;
/** The most occurrences put on record as passed over when a late one starts. */
const PASSED_OVER_LIMIT = 12;
// How long after a full deployment was seen the waiting is taken to have gone on: passes come
// every TICK_MS, so a longer silence means that nothing was watching.
const WAIT_SIGHTING_MS = 3 * TICK_MS;
const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

/** Why a one-time schedule ends without a run: its moment was missed. */
function endReason(schedule: ISchedule): 'missed' | undefined {
  const at = onceAt(schedule.cadence);
  const last = schedule.lastRun?.scheduledFor ?? schedule.lastRun?.firedAt;
  const ran = last != null && at != null && last.getTime() >= at.getTime();
  return at == null || (ran && schedule.lastRun?.status !== 'missed') ? undefined : 'missed';
}

/**
 * Why a late occurrence could not start. A full deployment is said only when it was seen
 * after the occurrence fell due and until about now: a stopped server or a failing
 * dependency leaves no newer sighting, and is not guessed at.
 */
function missedReason(
  capacityFullAt: Date | undefined,
  scheduledFor: Date,
  now: number,
): RunMissedReason {
  const seen = capacityFullAt?.getTime() ?? 0;
  return seen >= scheduledFor.getTime() && now - seen <= LEASE_MS ? 'no_capacity' : 'not_started';
}

/**
 * Why `at` was passed over when the occurrence due at `scheduledFor` started late. The run
 * before it was still waiting only where a server kept finding every place taken; a stopped
 * server leaves no sighting, so anything else was simply not started in time.
 */
function passedReason(
  { capacityWaits }: ISchedule,
  scheduledFor: Date,
  at: Date,
): PassedOccurrence['reason'] {
  const waited = capacityWaits?.some(
    ({ from, to }) =>
      to.getTime() >= scheduledFor.getTime() &&
      at.getTime() >= from.getTime() &&
      at.getTime() <= to.getTime() + WAIT_SIGHTING_MS,
  );
  return waited ? 'previous_waiting' : 'not_started';
}

/**
 * Whether the job currently at a run's conversationId is THIS occurrence's
 * generation. A replacement turn reuses the conversationId but strips the
 * scheduleId/scheduledFor metadata, so an identity mismatch means the original
 * job is gone and its status must not be attributed to (or its hash deleted for)
 * this scheduled run.
 */
function jobIdentityMatches(jobState: JobState | null, run: IScheduleRun): boolean {
  if (jobState == null || jobState.scheduleId !== run.scheduleId || jobState.scheduledFor == null) {
    return false;
  }
  const jobFor = new Date(jobState.scheduledFor).getTime();
  return jobFor === run.scheduledFor.getTime();
}

export type ScheduleEngine = {
  stop: () => void;
  /** Exposed for tests and the run-now handler: one full claim/fire pass. */
  runTick: () => Promise<number>;
  /** Looks for a waiting schedule at once, for when a run ended and its place is free. */
  wake: () => void;
  /** Exposed for tests: one awaitable reconciliation pass (the tick loop's is fire-and-forget). */
  reconcile: () => Promise<void>;
};

export function startScheduleEngine(deps: ScheduleEngineDeps): ScheduleEngine {
  let stopped = false;
  const stopController = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  let ticks = 0;
  const instanceId = `${process.pid}-${Math.random().toString(36).slice(2, 8)}`;

  /** The limits of a schedule's owner, resolved in their tenant, or `base` for an owner who is gone. */
  const ownerLimits = async (
    user: ISchedule['user'],
    base: ScheduleLimits,
  ): Promise<ScheduleLimits> => {
    const owner = await deps.getUserContext(user);
    return owner ? deps.runInTenantContext(owner, () => deps.getLimits(owner)) : base;
  };

  /**
   * Job-store-aware run reconciliation: pauses (`requires_action`) surface on
   * the run doc so overlap-skip ignores them; crashed runs become
   * `interrupted`; runs resumed elsewhere become `success` when the job store
   * still shows completion. Long-running generations are left alone.
   */
  const reconcile = withDetachedTelemetry(async (): Promise<void> => {
    try {
      await runAsSystem(async () => deps.reconcileRetainedJobs?.()).catch((error) =>
        logger.warn('[schedules] retained job recovery deferred:', error),
      );
      await runAsSystem(async () =>
        deps.reconcileFixedHolds?.(
          new Date(Date.now() - RECONCILE_MIN_RUN_AGE_MS),
          RECONCILE_BATCH,
        ),
      ).catch((error) => logger.warn('[schedules] fixed hold release deferred:', error));
      const limits = await deps.getLimits();
      const runs = await runAsSystem(() =>
        deps.methods.getRunsForReconciliation(
          new Date(Date.now() - RECONCILE_MIN_RUN_AGE_MS),
          RECONCILE_BATCH,
        ),
      );
      await runAsSystem(async () => {
        for (const run of runs) {
          // PER-ROW isolation. A single throwing row used to abort the whole pass.
          // Reconciliation is the backstop for exactly the states nothing else
          // settles, so it has to make progress on the rest; the examined-at stamp
          // below then rotates failures behind rows this pass did not inspect.
          try {
            if (run.fixedJob) continue; // Reconciled through the private provider receipt.
            let jobState: Awaited<ReturnType<typeof deps.getJobStatus>> | null = null;
            // Identity-fence the job lookup: a replacement user turn reuses this
            // conversationId but sheds the scheduleId/scheduledFor metadata. Only
            // trust the job's status when it still carries THIS occurrence's identity;
            // otherwise treat the job as gone (null) so a replacement generation's
            // status can never finalize — or its hash be deleted for — this run.
            // Resolve the run owner's limits so crash-reconciled auto-disable uses
            // the same per-principal threshold as an inline completion. Must run in
            // the OWNER's tenant context: getLimits resolves config via the ALS
            // tenant, and this loop is under runAsSystem (system tenant).
            const runLimits = await ownerLimits(run.user, limits);
            // All transitions go through recordRunOutcome so the schedule's lastRun
            // (and the card's status chip) tracks the run, including the pause.
            const finalize = async (
              status:
                | 'success'
                | 'interrupted'
                | 'error'
                | 'missed'
                | 'requires_action'
                | 'skipped_balance',
              error?: string,
              opts?: { omitConversationId?: boolean },
            ) => {
              const projection = projectScheduleMCPReceipt(
                { status, error, mcp: run.mcp },
                jobIdentityMatches(jobState, run)
                  ? [
                      ...readScheduleMCPReceipts(jobState?.scheduleOutcomeError),
                      ...(jobState?.scheduleMCPFailure ? [jobState.scheduleMCPFailure] : []),
                    ]
                  : [],
              );
              await deps.methods.recordRunOutcome({
                scheduleId: run.scheduleId,
                scheduledFor: run.scheduledFor,
                ...projection,
                ...(jobState?.fixedTerminal && { fixedTerminal: jobState.fixedTerminal }),
                ...(projection.status === 'requires_action' && jobState?.checkpointNamespace != null
                  ? { checkpointNamespace: jobState.checkpointNamespace }
                  : {}),
                conversationId: opts?.omitConversationId ? undefined : run.conversationId,
                clearConversationId: opts?.omitConversationId,
                autoDisableAfterFailures: runLimits.autoDisableAfterFailures,
              });
              return projection;
            };
            // Admission-only rows never reached the delivery or generation layers.
            // Their deterministic failure was stored with the reservation, so replay it
            // directly instead of waiting for the generic orphan timeout.
            if (run.status === 'started' && run.admissionOnly) {
              await finalize('error', run.error ?? 'MCP preflight unavailable', {
                omitConversationId: true,
              });
              continue;
            }
            jobState = run.conversationId ? await deps.getJobStatus(run.conversationId) : null;
            if (!jobIdentityMatches(jobState, run)) jobState = null;
            const jobStatus = jobState?.status ?? null;
            const ageMs = Date.now() - (run.firedAt?.getTime() ?? 0);
            // The clear runs AFTER finalize (the retained job is the only evidence if
            // the finalize write fails), which means a clear that keeps failing has no
            // natural retry: the now-terminal run never rescans, so nothing else would
            // reap the retained job. Retry the transient case inline; the store's own
            // aged-retained-job backstop bounds anything more persistent.
            const clearRetainedJob = async () => {
              for (let attempt = 1; attempt <= 2; attempt++) {
                try {
                  await deps.clearReconciledJob(run.conversationId as string, {
                    scheduleId: run.scheduleId,
                    scheduledFor: run.scheduledFor,
                  });
                  return;
                } catch (clearError) {
                  logger.warn(
                    `[schedules] failed to clear retained job for ${run.scheduleId} (attempt ${attempt}/2):`,
                    clearError,
                  );
                }
              }
            };
            if (jobStatus === 'running') {
              continue;
            }
            if (
              jobStatus != null &&
              (jobState?.terminalPersistencePending === true ||
                jobState?.providerDrained === false ||
                jobState?.terminalHostActionPending === true)
            )
              continue;

            // Surface a pause on the card (lastRun → requires_action). Also re-invoked for
            // a row ALREADY `requires_action`: recordRunOutcome flips the row before
            // projecting the card, so a crash between the two leaves the pause invisible
            // until this replays it. Both writes are idempotent.
            if (
              (run.status === 'started' || run.status === 'requires_action') &&
              jobStatus === 'requires_action'
            ) {
              // A resumed run claims capacity in Mongo BEFORE the approval CAS flips
              // the job back to `running`. During that short hand-off, the old paused
              // job is expected and must not re-pause the run (which would release the
              // newly claimed capacity slot while the continuation is about to run).
              // A stale stamp still falls through so a crashed resume can recover.
              if (run.status === 'started' && hasResumeHandoffInFlight(run, Date.now())) {
                continue;
              }
              const denied =
                projectScheduleMCPReceipt(
                  { status: 'requires_action', mcp: run.mcp },
                  readScheduleMCPReceipts(jobState?.scheduleOutcomeError),
                ).status === 'error';
              if (
                denied &&
                !(await deps.abortScheduledJob(
                  run.conversationId as string,
                  {
                    scheduleId: run.scheduleId,
                    scheduledFor: run.scheduledFor,
                    createdAt: jobState?.createdAt,
                  },
                  { preserve: true },
                ))
              )
                continue;
              const projection = await finalize('requires_action');
              if (projection.status === 'error') await clearRetainedJob();
              continue;
            }
            // A retained terminal job whose inline outcome hook failed transiently —
            // finalize the run from the retained status, then delete the job. The
            // delete is the cleanup path for `preserveForReconcile` jobs (kept
            // without `completedAt`, so the store's finished-job sweep never reaps
            // them); `conversationId` is guaranteed here since jobStatus was fetched.
            if (jobStatus === 'complete') {
              // Finalize either a paused OR a still-started run so it stops consuming
              // capacity / blocking overlap — but from the OWNER'S intended outcome when
              // it left one. A terminal `complete` covers a clean finish, a mid-run
              // balance refusal, and a provider failure the client swallowed into an
              // error part alike, so re-deriving `success` here turned a transient
              // outcome-write failure into a reset of the very streaks that drive
              // insufficient_balance and too_many_failures auto-disable.
              const intended = retainedOutcome(jobState, 'success');
              await finalize(intended.status, intended.error);
              await clearRetainedJob();
              continue;
            }
            if (jobStatus === 'error') {
              // Honor the stamp here too: a mid-continuation balance refusal claims an
              // `error` terminal but must walk the insufficient_balance streak.
              const intended = retainedOutcome(jobState, 'error');
              await finalize(intended.status, intended.error);
              await clearRetainedJob();
              continue;
            }
            if (jobStatus === 'aborted') {
              // ABORT FENCE, same rule as the deletion drains: a job flips `aborted`
              // the moment abortJob wins its status CAS, BEFORE the generation owner
              // has unwound and persisted (partial response, user message). Settling
              // here would release the run mid-persistence — the exact drain-mid-write
              // hazard the deletion paths defer on — so while the abort is in flight
              // the owner's own outcome write is the only settlement. Past the window
              // the owner is presumed dead and this backstop finalizes the run.
              if (hasAbortInFlight(run, Date.now())) {
                continue;
              }
              await finalize('interrupted', undefined, {
                omitConversationId: jobState?.createdEventEmitted !== true,
              });
              await clearRetainedJob();
              continue;
            }
            // A `started` run whose job is gone (jobStatus null). Every run records its
            // conversationId up front, so getJobStatus above already liveness-checked it: a
            // live long-running fire reads as `running` and is left alone. A fresh abort
            // also DELETES the job (account-deletion quiesce), so absence carries the same
            // abort fence as `aborted` above.
            //
            // But a jobless run is NOT automatically an orphan: fireSchedule reserves the
            // run and its capacity BEFORE the durable trigger delivery reaches the chat
            // route, and that delivery can be deferred (a `Retry-After` up to 24h, far past
            // the 30-minute cutoff) or dead-lettered by a pre-generation rejection (an
            // interactive limiter, PII, or moderation). Consult the durable delivery keyed
            // by the reservation before deciding.
            if (
              run.status === 'started' &&
              jobStatus == null &&
              !hasAbortInFlight(run, Date.now()) &&
              !hasResumeHandoffInFlight(run, Date.now())
            ) {
              let delivery: Awaited<ReturnType<typeof deps.getTriggerDelivery>> | null = null;
              try {
                delivery = run.deliveryKey ? await deps.getTriggerDelivery(run.deliveryKey) : null;
              } catch (deliveryError) {
                // Unknown is not gone: defer rather than orphan a possibly-live delivery.
                logger.warn(
                  `[schedules] delivery lookup failed for ${run.scheduleId}@${run.scheduledFor?.toISOString?.() ?? run.scheduledFor}; deferring:`,
                  deliveryError,
                );
                continue;
              }
              const deliveryStatus = delivery?.status;
              if (
                deliveryStatus === 'staging' ||
                deliveryStatus === 'batched' ||
                deliveryStatus === 'pending' ||
                deliveryStatus === 'leased'
              ) {
                // Admission is still live; the delivery will fire or dead-letter later.
                continue;
              }
              if (
                (deliveryStatus === 'dead' || ageMs > ORPHAN_RUN_AGE_MS) &&
                run.fixedScheduleTarget != null &&
                !(await cancelUnstartedFixedOccurrence(run, deps.methods.cancelFixedScheduleRun))
              ) {
                continue;
              }
              if (deliveryStatus === 'dead') {
                // Definitively failed before a generation ever existed. Record the error
                // PROMPTLY from the durable lastError and release capacity through the
                // ordinary outcome path — no need to wait the 30-minute orphan age.
                const failure = delivery?.lastError;
                /** The chat of a run that never began was only reserved. */
                const unstarted = { omitConversationId: run.fixedScheduleTarget == null };
                if (failure?.code === START_EXPIRED) {
                  const reason: RunMissedReason = 'not_started';
                  await finalize('missed', reason, unstarted);
                } else if (failure != null && lostAccess(failure)) {
                  const reason: RunRefusedReason = 'no_access';
                  await finalize('error', reason, unstarted);
                } else {
                  await finalize(
                    'error',
                    failure?.message ?? 'Scheduled delivery failed before running',
                  );
                }
                continue;
              }
              // `succeeded` (a generation ran; its own job/outcome evidence is the
              // authority) or NO delivery record (a legacy fire): only a genuinely aged
              // jobless run is an orphan.
              if (ageMs > ORPHAN_RUN_AGE_MS) {
                await finalize('interrupted');
              }
              continue;
            }
            if (
              run.status === 'requires_action' &&
              jobStatus == null &&
              ageMs > ABANDONED_PAUSE_AGE_MS &&
              !hasAbortInFlight(run, Date.now())
            ) {
              await finalize('interrupted');
            }
          } catch (rowError) {
            logger.error(
              `[schedules] reconciliation failed for run ${run.scheduleId}@${run.scheduledFor?.toISOString?.() ?? run.scheduledFor}:`,
              rowError,
            );
          }
        }
        // Stamp EVERY row this pass looked at, including the ones that threw — a row
        // that keeps failing must still rotate to the back, or it re-fills the window
        // and starves the rest, which is the same starvation the ordering exists to
        // prevent (and the per-row try/catch above already exists because of).
        await deps.methods
          .markRunsReconciled(runs)
          .catch((err) => logger.warn('[schedules] failed to stamp reconciled runs:', err));
      });

      // Catch terminal runs whose schedule bookkeeping never landed (a crash
      // between the run-row terminalization and the schedule counter update).
      const unbookkept = await runAsSystem(() =>
        deps.methods.getUnbookkeptRuns(
          new Date(Date.now() - RECONCILE_MIN_RUN_AGE_MS),
          RECONCILE_BATCH,
        ),
      );
      await runAsSystem(async () => {
        for (const run of unbookkept) {
          try {
            const runLimits = await ownerLimits(run.user, limits);
            await deps.methods.finalizeBookkeeping({
              scheduleId: run.scheduleId,
              scheduledFor: run.scheduledFor,
              status: run.status as
                | 'success'
                | 'error'
                | 'interrupted'
                | 'missed'
                | 'skipped_balance'
                | 'skipped_overlap'
                | 'skipped_mcp',
              conversationId: run.conversationId,
              error: run.error,
              mcp: run.mcp,
              autoDisableAfterFailures: runLimits.autoDisableAfterFailures,
              balanceSkipDisableThreshold: BALANCE_SKIP_DISABLE_THRESHOLD,
            });
            // The run is terminal but its OWNER crashed before bookkeeping, which is also
            // before it could release the job it retained for exactly this recovery. The
            // active-run pass clears its own; this one never did, and a preserved job is
            // kept WITHOUT `completedAt` precisely so the store's finished-job sweep
            // cannot reap it early — so nothing else would ever have. Identity-guarded,
            // and a no-op when no retained job is there.
            if (run.conversationId) {
              await deps
                .clearReconciledJob(run.conversationId, {
                  scheduleId: run.scheduleId,
                  scheduledFor: run.scheduledFor,
                })
                .catch((clearError) =>
                  logger.warn(
                    `[schedules] failed to clear retained job after bookkeeping replay for ${run.scheduleId}:`,
                    clearError,
                  ),
                );
            }
          } catch (rowError) {
            logger.error(
              `[schedules] bookkeeping replay failed for run ${run.scheduleId}:`,
              rowError,
            );
          }
        }
        // Same rotation as the active-run pass above: stamp every row this pass
        // looked at so persistent failures rotate to the back of the bounded
        // window instead of starving the rows behind them. Successful replays
        // left the query via bookkept:true; re-stamping them is harmless.
        await deps.methods
          .markRunsReconciled(unbookkept)
          .catch((err) => logger.warn('[schedules] failed to stamp replayed runs:', err));
      });

      // Erase soft-deleted schedules once their active runs have drained. Delete
      // disabled + marked them `deleting` and aborted in-flight jobs; the run
      // reconciliation above finalizes those runs, so here we erase only the
      // schedules with no run still active — their evidence is preserved until
      // settled. eraseScheduleIfDrained is idempotent, so concurrent workers are safe.
      await runAsSystem(async () => {
        const deleting = await deps.methods.getDeletingSchedules(RECONCILE_BATCH);
        for (const schedule of deleting) {
          if (schedule.target === 'fixed' && deps.drainFixedRun) {
            for (const run of await deps.methods.getActiveRunsForSchedule(schedule.id)) {
              if (run.fixedJob || run.fixedScheduleTarget) {
                await deps.drainFixedRun(run, String(schedule.user));
              }
            }
          }
          await (
            deps.eraseSettledSchedule
              ? deps.eraseSettledSchedule(schedule.id)
              : deps.methods.eraseScheduleIfDrained(schedule.id)
          ).catch(() => undefined);
        }
        // Rotate the window (never-attempted first) so a batch of undrainable rows
        // cannot re-fill it every pass and starve the rows behind them.
        await deps.methods
          .markEraseAttempted(deleting.map((schedule) => schedule.id))
          .catch((err) => logger.warn('[schedules] failed to stamp erase attempts:', err));
      });

      // Missed occurrences whose row could not be written when the schedule moved on.
      await runAsSystem(async () => {
        for (const id of await deps.methods.getSchedulesWithPendingMissed(RECONCILE_BATCH)) {
          await deps.methods
            .recordPendingMissed(id)
            .catch((err) => logger.warn(`[schedules] missed run not yet recorded for ${id}:`, err));
        }
      });

      // Re-arm schedules that are enabled but carry no nextRunAt. Creation arms in a
      // second write, so a crash or a failed arm leaves a row that LOOKS enabled to its
      // owner and occupies a slot while claimDueSchedule (which sorts on nextRunAt) can
      // never select it. Recovering here means the owner does not have to notice and
      // edit it; armSchedule is conditional on still being unarmed, so it cannot
      // disturb one that armed itself meanwhile.
      await runAsSystem(async () => {
        const unarmed = await deps.methods.getUnarmedSchedules(RECONCILE_BATCH);
        for (const schedule of unarmed) {
          const nextRunAt = computeNextRunAt({
            cadence: schedule.cadence,
            timezone: schedule.timezone,
            scheduleId: schedule.id,
          });
          if (nextRunAt == null) {
            // Uncomputable cadence is NOT transient (same policy as the claim path):
            // skipping left the row enabled-but-unarmed forever — holding the owner's
            // slot while never firing, and re-filling this bounded window until valid
            // crash-left rows behind it could never be recovered. Fenced on both the
            // claim token and revision so a concurrent edit that repairs the cadence
            // wins over this observation of the broken one.
            await deps.methods
              .disableSchedule(
                schedule.id,
                'invalid_schedule',
                schedule.claimToken,
                schedule.configRevision,
              )
              .catch((err) => {
                logger.warn(`[schedules] failed to disable unarmed ${schedule.id}:`, err);
              });
            continue;
          }
          await deps.methods.armSchedule(schedule.id, nextRunAt).catch((err) => {
            logger.warn(`[schedules] failed to re-arm ${schedule.id}:`, err);
          });
        }
      });
      await runAsSystem(() => sweepEnded(limits));
    } catch (error) {
      logger.error('[schedules] run reconciliation failed:', error);
    }
  }, 'schedule');

  /** Records the occurrences that fell due while the one now started waited. */
  const recordPassedOver = async (
    schedule: ISchedule,
    scheduledFor: Date,
    until: number,
  ): Promise<void> => {
    const passed: PassedOccurrence[] = [];
    let after = scheduledFor;
    for (;;) {
      const next = computeNextRunAt({
        cadence: schedule.cadence,
        timezone: schedule.timezone,
        scheduleId: schedule.id,
        endsAt: schedule.endsAt,
        after,
      });
      if (next == null || next.getTime() > until) break;
      passed.push({ scheduledFor: next, reason: passedReason(schedule, scheduledFor, next) });
      after = next;
    }
    if (passed.length === 0) return;
    await deps.methods
      .recordPassedOver(schedule, passed.slice(-PASSED_OVER_LIMIT))
      .catch((error) =>
        logger.warn(`[schedules] passed over runs not recorded for ${schedule.id}:`, error),
      );
  };

  /**
   * Starts one claimed occurrence, or gives it up when it is past its latest start. Answers
   * whether it took a place, found the deployment (`full`) or its owner (`capped`) without
   * one, or ended without asking for any.
   */
  const admit = (
    schedule: ISchedule,
    limits: ScheduleLimits,
  ): Promise<'started' | 'full' | 'capped' | 'ended'> =>
    runAsSystem(async () => {
      const scheduledFor = schedule.nextRunAt ?? new Date();
      /**
       * Advances this claimed occurrence without preserving a superseded holder.
       * Owner edits rotate the token/next occurrence but intentionally leave the old
       * lease in place; a fenced miss therefore releases only this worker's unique
       * holder. Infrastructure errors keep the lease as retry backoff, as before.
       */
      const advanceClaim = async (
        nextRunAt: Date | null,
        missed?: PendingMissedRun,
      ): Promise<boolean> => {
        try {
          const advanced = await deps.methods.advanceSchedule(
            schedule.id,
            nextRunAt,
            scheduledFor,
            schedule.claimToken,
            missed,
          );
          if (!advanced && schedule.leaseBy != null) {
            await deps.methods.releaseLeaseByHolder(schedule.id, schedule.leaseBy);
          }
          return advanced;
        } catch {
          // Leave the claim lease as bounded backoff for transient storage failures.
          return false;
        }
      };
      // Use the CLAIM's clock for the misfire cutoff: the claim wrote
      // leaseUntil = now + LEASE_MS from the claiming worker's clock, so
      // leaseUntil - LEASE_MS is that worker's "now" at claim, usually this very
      // process, making cutoff and claim self-consistent. (DocumentDB rules out the
      // server-clock `$$NOW` CAS; skew between REPLICAS shifts fire timing by at
      // most the skew and can never double-fire: the lease CAS and the unique
      // occurrence index arbitrate that regardless of clocks.)
      const dbNow = schedule.leaseUntil ? schedule.leaseUntil.getTime() - LEASE_MS : Date.now();
      // A one-time schedule has no later occurrence to make up for it, so it may still run for
      // as long as the operator allows one of those, whatever it waited for.
      const once = onceAt(schedule.cadence);
      const lateMs = dbNow - scheduledFor.getTime();
      let windowMs = once != null ? ON_TIME_MS : limits.startWithinMinutes * MINUTE_MS;
      if (once != null && lateMs > ON_TIME_MS) {
        try {
          // The owner's own limit, read only for a run that is late.
          const { once: allowed } = await ownerLimits(schedule.user, limits);
          windowMs = Math.max(ON_TIME_MS, allowed.lateMinutes * MINUTE_MS);
        } catch (error) {
          // Unknown is no reason to drop its only run: the lease expires and it is retried.
          logger.warn(`[schedules] could not read the limits for ${schedule.id}:`, error);
          return 'ended';
        }
      }
      // Next year's run, armed by a replica that reads one run as a yearly cadence. Such a
      // replica also adds its jitter to this year's, which is still the run that was meant.
      // The same goes for a run past the end of a repeating schedule.
      const over =
        isPastEnd(schedule, scheduledFor) ||
        (once != null && scheduledFor.getTime() - once.getTime() > SCHEDULE_JITTER_WINDOW_MS);
      // An occurrence past its latest start (the engine was down or paused, or no place freed
      // in time) is given up without firing, so a restart doesn't launch stale chats.
      if (over || lateMs > windowMs) {
        /** Moves on, and puts on record what is given up; a run past the end was never meant. */
        const giveUp = async (next: Date | null): Promise<void> => {
          const missed = over
            ? undefined
            : {
                scheduledFor,
                reason: missedReason(schedule.capacityFullAt, scheduledFor, dbNow),
                revision: schedule.configRevision,
              };
          if (!(await advanceClaim(next, missed)) || missed == null) return;
          // The schedule has moved on either way: reconciliation writes what this cannot.
          await deps.methods
            .recordPendingMissed(schedule.id)
            .catch((error) =>
              logger.warn(`[schedules] missed run not yet recorded for ${schedule.id}:`, error),
            );
        };
        const next = computeNextRunAt({
          cadence: schedule.cadence,
          timezone: schedule.timezone,
          scheduleId: schedule.id,
          endsAt: schedule.endsAt,
          // The first one that may still start, so a newer occurrence that fell due meanwhile
          // keeps its turn, and never one before the occurrence given up here. By the claim's own
          // clock (see dbNow above): a clock-behind worker would otherwise compute another
          // occurrence that is too late and reclaim the row.
          after: new Date(Math.max(scheduledFor.getTime(), dbNow - windowMs)),
        });
        if (once != null || (next == null && hasEnd(schedule))) {
          await giveUp(null);
          await deps.methods
            .finishSchedule(schedule.id, endReason(schedule))
            .catch((err) => logger.warn(`[schedules] failed to finish ${schedule.id}:`, err));
          logger.info(`[schedules] ${schedule.id} ended with no run left`);
          return 'ended';
        }
        if (next == null) {
          // Uncomputable cadence is NOT transient, so this occurrence can never run.
          // The advance below would clear nextRunAt AND the lease; doing that after a
          // transiently failed disable would leave `enabled: true` with no nextRunAt
          // and no disabledReason, permanently unclaimable and invisible. Bail
          // instead: the lease expires and the occurrence is retried.
          const disabled = await deps.methods
            .disableSchedule(schedule.id, 'invalid_schedule', schedule.claimToken)
            .then(() => true)
            .catch(() => false);
          if (!disabled) {
            return 'ended';
          }
        }
        // The SKIP-FORWARD itself, and the whole point of this branch. Without it nextRunAt keeps pointing at the stale
        // one, so every later tick reclaims and skips the same occurrence forever and
        // a schedule overdue past an outage never fires again.
        await giveUp(next);
        logger.info(`[schedules] gave up an occurrence of ${schedule.id} past its latest start`);
        return 'ended';
      }
      try {
        const result = await fireSchedule(
          // The dispatch boundary observes shutdown from BOTH signals: the
          // coordinator flag flips before the listener starts closing (ahead of
          // any pre-drain task ordering), and the engine's own stop covers direct
          // runTick callers outside a coordinated shutdown.
          { ...deps, isShuttingDown: () => stopped || isShutdownInProgress() },
          schedule,
          limits,
          scheduledFor,
          {
            dbNow: new Date(dbNow),
            signal: stopController.signal,
          },
        );
        if (result.fired) {
          await recordPassedOver(schedule, scheduledFor, dbNow);
          return 'started';
        }
        if (result.skipped === 'capacity') {
          return result.deploymentFull === true ? 'full' : 'capped';
        }
      } catch (error) {
        // A transient preflight throw (user/config/permission/balance/capacity query)
        // must NOT advance past this occurrence: advancing schedules the NEXT
        // recurrence, so the due one is discarded permanently with no ScheduleRun row
        // and no evidence it was ever attempted. Leave nextRunAt alone and keep the
        // claim lease as backoff: the lease expires and the SAME occurrence is
        // re-claimed and retried, matching how the fire path already treats a
        // transient file-resolution failure.
        logger.error(`[schedules] unexpected fire error for ${schedule.id} (will retry):`, error);
        // An UNCOMPUTABLE cadence is the one non-transient case: retrying can never
        // make progress, and leaving the lease would re-claim the same occurrence
        // forever. Disable so it stops being due, and only then clear nextRunAt:
        // advancing on a failed disable would leave `enabled: true` with no nextRunAt
        // and no disabledReason (permanently unclaimable and invisible). Everything
        // else falls through untouched: nextRunAt and the lease both stand.
        const next = computeNextRunAt({
          cadence: schedule.cadence,
          timezone: schedule.timezone,
          scheduleId: schedule.id,
          endsAt: schedule.endsAt,
          // The claim's clock (see the misfire branch) so a skewed worker doesn't
          // reschedule to an already-due occurrence and reclaim the same row.
          after: new Date(dbNow),
        });
        // A schedule's last run stays due, as any other retry does.
        if (next == null && !hasEnd(schedule)) {
          const disabled = await deps.methods
            .disableSchedule(schedule.id, 'invalid_schedule', schedule.claimToken)
            .then(() => true)
            .catch(() => false);
          if (disabled) {
            await advanceClaim(null);
          }
        }
      }
      return 'ended';
    });

  /** Admissions still going, also ones a pass no longer waits for. */
  const admissions = new Set<Promise<void>>();

  /**
   * Finishes schedules that have no run left, and removes the ones that finished long ago.
   * A run's own outcome finishes its schedule at once; this covers a crash, an occurrence that
   * was let go without a run, and one an older replica settled.
   */
  const sweepEnded = async (limits: ScheduleLimits): Promise<void> => {
    for (const schedule of await deps.methods.getEndedSchedules(RECONCILE_BATCH)) {
      try {
        const next = computeNextRunAt({ ...schedule, scheduleId: schedule.id });
        const at = onceAt(schedule.cadence);
        if (schedule.nextRunAt == null && next != null) {
          // Inserted and never armed: a run is still ahead, so it only needs arming.
          await deps.methods.armSchedule(schedule.id, next);
          continue;
        }
        if (schedule.nextRunAt == null && at != null && schedule.claimToken == null) {
          // The same, found after its moment. Nothing has taken it yet, so it is due like any
          // other late one, and the claim decides whether it is too late for its owner.
          await deps.methods.armSchedule(schedule.id, at, undefined, true);
          continue;
        }
        await deps.methods.finishSchedule(schedule.id, endReason(schedule));
      } catch (error) {
        logger.warn(`[schedules] failed to finish ${schedule.id}:`, error);
      }
    }
    const before = new Date(Date.now() - limits.once.keepDays * DAY_MS);
    for (const { id, user } of await deps.methods.getFinishedSchedules(before, RECONCILE_BATCH)) {
      // Hidden now, and erased with its run history by the sweep above once it is drained.
      // Not one that was turned on again since it was read.
      await deps.methods.markScheduleDeleting(id, user, before).catch((error) => {
        logger.warn(`[schedules] failed to remove finished ${id}:`, error);
      });
    }
  };

  /**
   * One claim/fire pass. Claims and cross-tenant reconciliation run in a system
   * tenant context (the claim scans all tenants; strict tenant isolation would
   * otherwise throw on the unscoped query). The fire itself re-enters the
   * owner's context via `runInTenantContext`.
   */
  const pass = withDetachedTelemetry(async (note: boolean): Promise<number> => {
    // GLOBAL kill switch: stop claiming entirely. This is the operator's hard stop
    // (SCHEDULES_DISABLED, or `interface.schedules: false` in the BASE config), which
    // no principal override can widen — distinct from per-principal availability below.
    // Deliberately gates CLAIMS only; reconcile() is never gated, because in-flight
    // runs must still be settled while the feature is off or they strand `started`
    // rows and leak capacity forever.
    if (await deps.isGloballyDisabled()) {
      return 0;
    }
    // Do NOT gate claims on the per-principal `enabled`: schedules can be enabled per
    // user/role/tenant, so gating here would silently never fire those users'
    // occurrences. The fire path re-resolves the OWNER's limits and skips ('disabled')
    // any occurrence whose owner has the feature off, so an owner-scoped disable is
    // still honored. The base config only supplies the per-tick claim budget.
    const limits = await deps.getLimits();
    const claim = (params: { user?: string; before?: Date; notBefore?: Date }) =>
      // Claim + the fire's pre-owner-context bookkeeping (disable/advance,
      // cross-tenant reads) run as system; fireSchedule re-enters owner context
      // internally for the run-specific work.
      runAsSystem(() =>
        deps.methods.claimDueSchedule({ instanceId, leaseMs: LEASE_MS, ...params }),
      );
    const latest = new Date(Date.now() - limits.startWithinMinutes * 60_000);
    // Several side by side once there is one: after an outage many are too late, and those that
    // may still start wait until these are given up.
    let left = EXPIRY_BATCH;
    const nextLate = async () => (left-- > 0 ? claim({ before: latest }) : null);
    const giveUpFrom = async (first: Awaited<ReturnType<typeof nextLate>>): Promise<void> => {
      for (let late = first; late != null; late = await nextLate()) {
        await admit(late, limits);
      }
    };
    const first = await nextLate();
    if (first != null) {
      const others = Array.from({ length: limits.admissionConcurrency - 1 }, async () =>
        giveUpFrom(await nextLate()),
      );
      await Promise.all([giveUpFrom(first), ...others]);
    }

    const [{ takenSlots, unslotted, owners }, due] = await runAsSystem(() =>
      Promise.all([
        deps.methods.getCapacityOccupancy(),
        deps.methods.getDueSchedules(latest, LINE_LIMIT),
      ]),
    );
    if (due.length === 0) return 0;
    const line = new Map<string, Waiting & { due: number[] }>();
    for (const { user, nextRunAt } of due) {
      const owner = String(user);
      const since = nextRunAt?.getTime() ?? 0;
      const waiting = line.get(owner);
      if (waiting) waiting.due.push(since);
      else line.set(owner, { owner, since, running: 0, due: [since] });
    }
    for (const owner of owners) {
      const waiting = line.get(owner);
      if (waiting) waiting.running += 1;
    }

    // Admission has its own bounded pool. MCP readiness runs before a generation slot is
    // reserved, so a slow external server must not make its schedule hold back healthy ones:
    // past SLOW_ADMISSION_MS it no longer counts against the free places. The durable capacity
    // allocator in fireSchedule remains the cross-replica authority for actual generations.
    let free = limits.fireConcurrency - takenSlots.length - unslotted;
    const budget = limits.admissionConcurrency;
    let claims = 0;
    let fired = 0;
    const capped: string[] = [];
    const undecided = new Set<Promise<void>>();
    while (admissions.size < budget && claims < budget && !stopped && !isShutdownInProgress()) {
      if (free <= 0) {
        if (undecided.size === 0) break;
        await Promise.race(undecided);
        continue;
      }
      const next = [...line.values()].sort(byTurn)[0];
      if (next == null) {
        if (undecided.size === 0) break;
        await Promise.race(undecided);
        continue;
      }
      const schedule = await claim({ user: next.owner, notBefore: latest });
      if (schedule == null) {
        line.delete(next.owner);
        continue;
      }
      claims += 1;
      free -= 1;
      next.running += 1;
      next.due.shift();
      next.since = next.due[0];
      if (next.due.length === 0) line.delete(next.owner);

      let counted = true;
      const giveBack = () => {
        if (counted) free += 1;
        counted = false;
      };
      const fire: Promise<void> = admit(schedule, limits)
        .then((outcome) => {
          if (outcome === 'started') {
            fired += 1;
            return;
          }
          next.running -= 1;
          if (outcome === 'ended') return giveBack();
          // Asked again in this pass, it would be refused again.
          line.delete(next.owner);
          if (outcome === 'capped') {
            capped.push(schedule.id);
            giveBack();
          } else {
            free = 0;
          }
        })
        .catch((error) => {
          giveBack();
          logger.error(`[schedules] admission of ${schedule.id} failed:`, error);
        })
        .finally(() => admissions.delete(fire));
      admissions.add(fire);
      let slow: NodeJS.Timeout | undefined;
      const decided = Promise.race([
        fire,
        new Promise<void>((resolve) => {
          slow = setTimeout(() => {
            giveBack();
            resolve();
          }, SLOW_ADMISSION_MS);
          slow.unref?.();
        }),
      ]).then(() => {
        clearTimeout(slow);
        undecided.delete(decided);
      });
      undecided.add(decided);
    }
    // Not for the slow ones: a place that frees meanwhile must not wait for their servers.
    await Promise.all(undecided);
    // What a schedule given up later for lateness can honestly say it waited for.
    const full = free <= 0 && fired < due.length;
    if (note && (full || capped.length > 0)) {
      const at = new Date();
      const continuing = new Date(at.getTime() - WAIT_SIGHTING_MS);
      await runAsSystem(() =>
        deps.methods.markCapacityFull(at, continuing, full ? undefined : capped),
      ).catch((error) => logger.warn('[schedules] could not note a full deployment:', error));
    }
    return fired;
  }, 'schedule');

  /** The last pass asked for, and the one among them that has not begun. */
  let passing: Promise<number> | null = null;
  let upcoming: Promise<number> | null = null;
  let noting = false;
  /** One pass at a time. Whoever asks during one waits for the next, and for none after it: runs
   *  that keep ending must not hold up the timer, which also reconciles. */
  const runTick = (note = true): Promise<number> => {
    noting ||= note;
    if (upcoming != null) return upcoming;
    const earlier = passing;
    const own: Promise<number> = (async () => {
      await earlier?.catch(() => undefined);
      const noted = noting;
      noting = false;
      upcoming = null;
      return pass(noted);
    })().finally(() => {
      if (passing === own) passing = null;
    });
    upcoming = own;
    passing = own;
    return own;
  };

  const wake = () => {
    if (stopped || isShutdownInProgress()) return;
    void runTick(false).catch((error) => logger.error('[schedules] pass failed:', error));
  };

  const scheduleNext = () => {
    if (stopped) {
      return;
    }
    timer = setTimeout(tick, TICK_MS + Math.floor(Math.random() * TICK_JITTER_MS));
    timer.unref?.();
  };

  let activePass: Promise<void> | null = null;

  const tick = withDetachedTelemetry(async (): Promise<void> => {
    if (stopped) {
      return;
    }
    const current = (async () => {
      try {
        if (ticks % 4 === 0) {
          await reconcile();
        }
        ticks += 1;
        await runTick();
      } catch (error) {
        logger.error('[schedules] tick failed:', error);
      }
    })().finally(() => {
      activePass = null;
    });
    activePass = current;
    await current;
    scheduleNext();
  }, 'schedule');

  void reconcile();
  scheduleNext();

  const engine: ScheduleEngine = {
    stop: () => {
      stopped = true;
      stopController.abort(new Error('Schedule engine stopped'));
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
    },
    runTick: () => runTick(),
    wake,
    reconcile,
  };

  // PRE-DRAIN: the default post-drain phase leaves this timer armed while the HTTP
  // listener is closing and the generation manager has already begun refusing new jobs.
  // A tick in that window claims a due occurrence, fails its loopback POST against a
  // server that is shutting down, and books the failure against the schedule — walking a
  // healthy schedule toward auto-disable for nothing more than a restart. Stopping the
  // timer alone only narrowed the window: a pass ALREADY in flight could still claim a
  // due occurrence and lose its loopback POST against the closing listener, so the
  // shutdown also AWAITS the active pass — the coordinator's drain then holds the
  // listener open until that pass's fire completes or its claim is released.
  // Occurrences skipped by stopping early are simply still due at restart.
  registerShutdownTask(
    'schedule engine',
    async () => {
      engine.stop();
      await activePass;
      // One that a freed place started; its caller has logged what went wrong.
      await passing?.catch(() => undefined);
      await Promise.all(admissions);
    },
    { phase: 'pre-drain' },
  );

  logger.info('[schedules] engine started');
  return engine;
}

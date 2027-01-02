import { logger } from '@librechat/data-schemas';
import type {
  IAgentEventActorContextMeta,
  ICompactionSemanticIndexProjection,
} from '@librechat/data-schemas';
import type { Agents } from 'librechat-data-provider';
import type {
  IJobStoreV2,
  JobMetadataPatch,
  SerializableJobData,
  SteerQueueItem,
} from '~/stream/interfaces/IJobStore';
import type { ActivityPhaseSnapshot } from '~/agents/activityPhases/runtime';
import type { ToolInputResumeValue } from '~/agents/hitl/input';
import type { TurnContextPin } from '~/agents/turnContext/pin';
import type { AuthoredSkillBinding } from '~/agents/authored';
import type { DecisionAuditor } from '~/agents/hitl/audit';
import {
  JobStatusTransitionDeadlineError,
  isPendingActionExpired,
  isPendingActionStale,
  APPROVAL_EXPIRED_ERROR,
  PAUSE_PERSISTENCE_TIMEOUT_ERROR,
  PAUSE_PERSISTENCE_TIMEOUT_MS,
} from '~/stream/interfaces/IJobStore';
import { appendResolvedToolApprovals } from '~/agents/hitl/resume';
import { generationWriteEpoch } from './internal/providerLease';
import { appendResolvedToolInputs } from '~/agents/hitl/input';

export interface ApprovalLifecycleCallbacks {
  revokePausedWrites?: (job: SerializableJobData, epoch: number) => Promise<boolean>;
  hasProviderDrain?: (streamId: string, createdAt: number, provider: string) => Promise<boolean>;
  onPaused?: (streamId: string, createdAt: number, actionId: string) => void;
  /** The pause is stored with memories, which may have changed meanwhile. */
  onMemoryKept?: (streamId: string, createdAt: number, pin: TurnContextPin) => Promise<void>;
  onResumed?: (streamId: string, createdAt: number, fenced?: boolean) => void | Promise<void>;
  /** Every decision on a tool call passes here, right before it takes effect. */
  auditDecision?: DecisionAuditor;
  onExpired?: (streamId: string, createdAt: number) => void;
  /** Ends a pause that a decision found past its deadline the way the sweep does, so that the
   *  host's expiry hook runs and subscribers hear of it. */
  lapse?: (streamId: string, actionId: string | undefined, createdAt: number) => Promise<boolean>;
  onPausePersistenceFailed?: (
    streamId: string,
    createdAt: number,
    error: string,
    drainedSteers: SteerQueueItem[],
  ) => void | Promise<void>;
}

export interface ApprovalPauseOptions {
  discoveredTools?: string[];
  authoredSkills?: AuthoredSkillBinding[];
  /** Skills the turn's branch had invoked before it; primed again on resume. */
  invokedSkills?: string[];
  activityPhaseSnapshot?: ActivityPhaseSnapshot;
  compactionSemanticIndex?: ICompactionSemanticIndexProjection;
  /** The turn's context anchor; the resumed run renders its system prompt from it. */
  turnContextPin?: TurnContextPin;
  /** Calibration and fading state at the pause; seeds the resumed run's pruner. */
  contextMeta?: IAgentEventActorContextMeta;
  /** Generation identity observed by the interrupted run. */

  expectedCreatedAt?: number;
  expectedProviderExecutionId?: string;
  /** Hold Stop/resume until the paused assistant row is durably unfinished. */
  persistencePending?: boolean;
  /** Versioned pointer to the canonical signed Conversation suspension. */
  agentEventSuspension?: import('~/agents/triggers/types').AgentEventSuspensionProjection;
}

export const PENDING_ACTION_EXPIRED_CODE = 'HITL_ACTION_EXPIRED';

export class PendingActionExpiredError extends Error {
  readonly code: typeof PENDING_ACTION_EXPIRED_CODE = PENDING_ACTION_EXPIRED_CODE;

  constructor() {
    super('The pending action expired before it could be exposed for review');
    this.name = 'PendingActionExpiredError';
  }
}

const PAUSE_PERSISTENCE_ACTION_PREFIX = 'pause-persistence:';

export function pausePersistenceActionId(actionId: string): string {
  return `${PAUSE_PERSISTENCE_ACTION_PREFIX}${actionId}`;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * The guarded lifecycle of a run paused for human review (`requires_action`).
 *
 * Owns the legal transitions — pause, resolve, expire — behind one interface,
 * on top of the store's atomic {@link IJobStore.transitionStatus}. Callers
 * (approval routes, the status endpoint, the run seam) cross this seam instead
 * of re-implementing the "is this transition legal from the current state, and
 * is it safe under a concurrent second submit" logic at each site.
 *
 * Race-safety is the point. Two approval clicks racing to resume the same job
 * must not both drive the run — a double-drive re-executes tools and
 * double-bills. {@link resolve} returns `true` to exactly one caller; the loser
 * gets `false`. The same guard protects {@link pause} (don't pause a job that
 * was aborted between the interrupt firing and the mark) and {@link expire}.
 *
 * State machine:
 * ```
 *   running ──pause(pendingAction)──▶ requires_action
 *   requires_action ──resolve()──────▶ running
 *   requires_action ──expire()───────▶ aborted   (the edge that was undefined)
 * ```
 */
export class ApprovalLifecycle {
  constructor(
    private readonly store: IJobStoreV2,
    private readonly callbacks: ApprovalLifecycleCallbacks = {},
  ) {}

  /**
   * `running → requires_action`, attaching the pending review record.
   * Returns `false` when the job was not running (aborted mid-flight, gone),
   * so a late interrupt is dropped rather than pausing a dead job.
   */
  async pause(
    streamId: string,
    pendingAction: Agents.PendingAction,
    options: ApprovalPauseOptions = {},
  ): Promise<boolean> {
    if (
      options.expectedProviderExecutionId != null &&
      this.store.providerGuardedStatusTransitions !== true
    )
      throw new Error('Provider-guarded approval transitions are unavailable');
    if (isPendingActionExpired({ pendingAction })) {
      throw new PendingActionExpiredError();
    }
    const job = await this.store.getJob(streamId);
    if (
      !job ||
      job.status !== 'running' ||
      (options.expectedCreatedAt != null && job.createdAt !== options.expectedCreatedAt)
    ) {
      return false;
    }
    const expectedCreatedAt = options.expectedCreatedAt ?? job.createdAt;
    const discoveredTools = options.discoveredTools;
    const activityPhaseSnapshot = options.activityPhaseSnapshot;
    const compactionSemanticIndex = options.compactionSemanticIndex;
    const contextMeta = options.contextMeta;
    /** The normal receipt TTL matches a running job, but a review pause can
     * live for 24h or an explicit later expiry. The store extends every
     * receipt in the SAME CAS that closes running enqueues: a separate pass
     * before or after the transition leaves either an enqueue or crash gap. */
    const pauseReceiptTtl = Math.max(
      24 * 60 * 60,
      pendingAction.expiresAt != null
        ? Math.ceil((pendingAction.expiresAt - Date.now()) / 1000) + 60
        : 0,
    );
    const clearFields: Array<'contextMeta' | 'a2aPausedTasks'> = [];
    if (contextMeta == null) clearFields.push('contextMeta');
    if (!pendingAction.a2aPausedTasks?.length) clearFields.push('a2aPausedTasks');
    const persistenceStartedAt = Date.now();
    let ok: boolean;
    try {
      ok = await this.store.transitionStatus(streamId, {
        from: 'running',
        to: 'requires_action',
        // pendingActionId is the flat mirror the atomic resolve/expire guard on.
        patch: {
          pendingAction,
          pendingActionId:
            options.persistencePending === true
              ? pausePersistenceActionId(pendingAction.actionId)
              : pendingAction.actionId,
          ...(pendingAction.a2aPausedTasks?.length
            ? { a2aPausedTasks: pendingAction.a2aPausedTasks }
            : {}),
          ...(options.persistencePending === true && {
            terminalPersistencePending: true,
            terminalPersistenceStartedAt: persistenceStartedAt,
          }),
          ...(discoveredTools != null && discoveredTools.length > 0
            ? { discoveredTools: [...discoveredTools] }
            : {}),
          ...(options.authoredSkills != null ? { authoredSkills: options.authoredSkills } : {}),
          ...(options.invokedSkills != null && options.invokedSkills.length > 0
            ? { invokedSkills: [...options.invokedSkills] }
            : {}),
          ...(activityPhaseSnapshot != null ? { activityPhaseSnapshot } : {}),
          ...(compactionSemanticIndex != null ? { compactionSemanticIndex } : {}),
          ...(options.turnContextPin != null ? { turnContextPin: options.turnContextPin } : {}),
          ...(contextMeta != null ? { contextMeta } : {}),
          ...(options.agentEventSuspension != null
            ? { agentEventSuspension: options.agentEventSuspension }
            : {}),
        },
        /** A re-pause with nothing persistable must not leave the previous
         * segment's calibration, tier, or prior A2A pause ids on the job. */
        ...(clearFields.length > 0 ? { clear: clearFields } : {}),
        expectCreatedAt: expectedCreatedAt,
        expectProviderExecutionId: options.expectedProviderExecutionId,
        notAfterMs: pendingAction.expiresAt,
        steerReceiptTtlSeconds: pauseReceiptTtl,
      });
    } catch (error) {
      if (error instanceof JobStatusTransitionDeadlineError) {
        throw new PendingActionExpiredError();
      }
      throw error;
    }
    if (ok) {
      this.callbacks.onPaused?.(streamId, expectedCreatedAt, pendingAction.actionId);
      if (options.turnContextPin?.memory) {
        await this.callbacks.onMemoryKept?.(streamId, expectedCreatedAt, options.turnContextPin);
      }
      logger.debug(
        `[ApprovalLifecycle] paused for review: ${streamId} action=${pendingAction.actionId}`,
      );
    }
    return ok;
  }

  /**
   * True only while this exact paused action still owns the durable response
   * persistence barrier installed by {@link pause}. Terminal and resume CASes
   * wait for the barrier, so a controller that observes `true` may safely write
   * its `unfinished:true` response before releasing it.
   */
  async ownsPausePersistence(
    streamId: string,
    expectedActionId: string,
    expectedCreatedAt?: number,
    expectedProviderExecutionId?: string,
  ): Promise<boolean> {
    const job = await this.store.getJob(streamId);
    return (
      job?.status === 'requires_action' &&
      job.terminalPersistencePending === true &&
      job.pendingAction?.actionId === expectedActionId &&
      job.pendingActionId === pausePersistenceActionId(expectedActionId) &&
      (expectedProviderExecutionId == null ||
        job.providerExecutionId === expectedProviderExecutionId) &&
      (expectedCreatedAt == null || job.createdAt === expectedCreatedAt)
    );
  }

  /** Release the exact pause barrier after its required response write settles. */
  async finishPausePersistence(
    streamId: string,
    expectedActionId: string,
    expectedCreatedAt?: number,
    expectedProviderExecutionId?: string,
    handoffReceiptId?: string,
  ): Promise<boolean> {
    if (expectedProviderExecutionId != null && this.store.providerGuardedStatusTransitions !== true)
      throw new Error('Provider-guarded approval transitions are unavailable');
    return this.store.transitionStatus(streamId, {
      from: 'requires_action',
      to: 'requires_action',
      patch: {
        pendingActionId: expectedActionId,
        terminalPersistencePending: false,
        ...(handoffReceiptId != null && { handoffReceiptId }),
      },
      clear: ['terminalPersistenceStartedAt'],
      expectActionId: pausePersistenceActionId(expectedActionId),
      expectCreatedAt: expectedCreatedAt,
      expectProviderExecutionId: expectedProviderExecutionId,
    });
  }

  /**
   * Wait for a live pause writer, or recover its lock after the bounded owner
   * deadline. Every requires_action→running/terminal path crosses this helper,
   * making the pause response write linearize before either competing outcome.
   */
  async waitForPausePersistence(
    streamId: string,
    expectedCreatedAt?: number,
    detached?: () => boolean,
  ): Promise<Awaited<ReturnType<IJobStoreV2['getJob']>>> {
    for (;;) {
      if (detached?.()) return null;
      const job = await this.store.getJob(streamId);
      if (
        !job ||
        job.status !== 'requires_action' ||
        job.terminalPersistencePending !== true ||
        (expectedCreatedAt != null && job.createdAt !== expectedCreatedAt)
      ) {
        return job;
      }

      const startedAt = job.terminalPersistenceStartedAt ?? job.createdAt;
      const elapsed = Date.now() - startedAt;
      if (elapsed >= PAUSE_PERSISTENCE_TIMEOUT_MS) {
        const failed = await this.failStalePausePersistence(
          streamId,
          expectedCreatedAt ?? job.createdAt,
        );
        if (!failed) {
          const current = await this.store.getJob(streamId);
          if (
            current?.createdAt === job.createdAt &&
            current.status === 'requires_action' &&
            current.terminalPersistencePending === true &&
            current.pendingActionId === job.pendingActionId
          ) {
            throw new Error(
              `Unable to safely terminalize stale pause-persistence barrier: ${streamId}`,
            );
          }
        }
        continue;
      }

      await delay(Math.min(25, PAUSE_PERSISTENCE_TIMEOUT_MS - elapsed));
    }
  }

  /**
   * Fail a pause writer whose bounded persistence lease expired. The terminal
   * CAS is fenced to the exact action and generation and parks all accepted
   * steers in the same store transaction. Returning the ordinary action id to
   * callers here would be unsafe: the user, assistant, or conversation rows may
   * never have committed before the writer disappeared.
   */
  async failStalePausePersistence(streamId: string, expectedCreatedAt?: number): Promise<boolean> {
    const job = await this.store.getJob(streamId);
    if (
      !job ||
      job.status !== 'requires_action' ||
      job.terminalPersistencePending !== true ||
      job.pendingActionId == null ||
      (expectedCreatedAt != null && job.createdAt !== expectedCreatedAt)
    ) {
      return false;
    }

    const startedAt = job.terminalPersistenceStartedAt ?? job.createdAt;
    if (Date.now() - startedAt < PAUSE_PERSISTENCE_TIMEOUT_MS) {
      return false;
    }

    const completedAt = Date.now();
    const drainedSteers = await this.store.transitionStatusAndDrainSteers(streamId, {
      from: 'requires_action',
      to: 'error',
      expectActionId: job.pendingActionId,
      expectCreatedAt: job.createdAt,
      patch: {
        completedAt,
        error: PAUSE_PERSISTENCE_TIMEOUT_ERROR,
        ...(job.agentEventDeliveryKey != null && { terminalHostActionPending: true }),
      },
      clear: [
        'pendingAction',
        'pendingActionId',
        'terminalPersistencePending',
        'terminalPersistenceStartedAt',
      ],
    });
    if (drainedSteers == null) {
      return false;
    }

    logger.error(`[ApprovalLifecycle] Pause persistence timed out: ${streamId}`);
    try {
      await this.callbacks.onPausePersistenceFailed?.(
        streamId,
        job.createdAt,
        PAUSE_PERSISTENCE_TIMEOUT_ERROR,
        drainedSteers,
      );
    } catch (error) {
      // The durable fail-closed transition already won. Notification/resource
      // cleanup is best-effort here and must not turn resolve() into a retry of
      // an action that is now terminal.
      logger.error(
        `[ApprovalLifecycle] Failed to retire timed-out pause runtime: ${streamId}`,
        error,
      );
    }
    return true;
  }

  /**
   * True once the owner that paused this run has let go of it. A review can be answered as soon
   * as its pause is saved, which is before the owner closes its last writes and records its
   * drain, so an answer given in between waits for that record. The wait covers one lease: by
   * then an owner that died has lost the pause, and one that is still running keeps it.
   */
  private async waitForDrain(job: SerializableJobData, provider: string): Promise<boolean> {
    const { streamId, createdAt, pendingActionId, providerLeasePolicy: lease } = job;
    const revoke = async () =>
      (await this.store.revokeExpiredPausedLease?.(streamId, createdAt, provider)) === true;
    if (await revoke()) return true;
    const wait = Math.min(
      (lease?.ttlMs ?? 0) + (lease?.graceMs ?? 0),
      PAUSE_PERSISTENCE_TIMEOUT_MS,
    );
    const deadline = performance.now() + wait;
    for (let left = wait; left > 0; left = deadline - performance.now()) {
      await delay(Math.min(25, left));
      const current = await this.store.getJob(streamId);
      if (
        current?.status !== 'requires_action' ||
        current.createdAt !== createdAt ||
        current.pendingActionId !== pendingActionId ||
        current.providerExecutionId !== provider
      )
        return false;
      if (current.providerDrained === true) return true;
    }
    return revoke();
  }

  /**
   * The pending review record, or `null` when the job isn't awaiting review.
   * A past-`expiresAt` record reads as `null` (lazy expiry) so a stale prompt
   * is never surfaced to a UI or fed to a resume.
   */
  async peek(streamId: string): Promise<Agents.PendingAction | null> {
    const job = await this.store.getJob(streamId);
    if (!job || job.status !== 'requires_action') {
      return null;
    }
    // isPendingActionStale covers both a missing record and a past-expiry one.
    return isPendingActionStale(job) ? null : (job.pendingAction ?? null);
  }

  /**
   * `requires_action → running`, atomically. Returns `true` to the single
   * caller that won the transition; `false` if the job was not paused, was
   * already resumed by a racing submit, no longer matches `expectedActionId`,
   * or had expired — in which case it is moved to a terminal state instead of
   * resumed.
   *
   * Pass `expectedActionId` (the id the user actually decided on, from the
   * approval route) so a stale decision can't resume a job that has since
   * paused for a *different* action. Omit it only for callers with no specific
   * action in hand.
   *
   * The caller MUST treat `false` as "do not drive the run": only the `true`
   * winner may re-enter the agent.
   * A durable dispatcher may reconcile its own preselected provider identity after
   * a lost acknowledgement, but must still win that segment's provider-start CAS.
   * `expectedProviderExecutionId` fences the paused segment as well as the action/epoch.
   * `toolDecisions` and `toolInputs` are added to the job's records in the same write.
   */
  async resolve(
    streamId: string,
    expectedActionId?: string,
    resumePatch?: JobMetadataPatch & {
      toolDecisions?: readonly Agents.ToolApprovalResolution[];
      toolInputs?: ToolInputResumeValue['answers'];
    },
    expectedCreatedAt?: number,
    expectedProviderExecutionId?: string,
    responseReservedAt?: number,
  ): Promise<boolean> {
    if (expectedProviderExecutionId != null && this.store.providerGuardedStatusTransitions !== true)
      throw new Error('Provider-guarded approval transitions are unavailable');
    const job = await this.waitForPausePersistence(streamId, expectedCreatedAt);
    if (
      !job ||
      job.status !== 'requires_action' ||
      (expectedCreatedAt != null && job.createdAt !== expectedCreatedAt) ||
      (expectedProviderExecutionId != null &&
        job.providerExecutionId !== expectedProviderExecutionId)
    ) {
      return false;
    }
    // Do not replace the paused segment until its fixed conversation writers have closed.
    if (
      job.fixedScheduleToken &&
      (this.store.providerGuardedStatusTransitions !== true ||
        job.providerDrained !== true ||
        !job.providerExecutionId ||
        !resumePatch?.providerExecutionId ||
        resumePatch.providerExecutionId === job.providerExecutionId ||
        !(await this.callbacks.hasProviderDrain?.(
          streamId,
          job.createdAt,
          job.providerExecutionId,
        )))
    )
      return false;
    if (!job.pendingAction) {
      // The prompt was lost (e.g. a malformed record dropped on deserialize).
      // It can't be reviewed, so finalize the job instead of driving a resumed
      // run with no reviewed interrupt payload — consistent with how the active
      // listing and cleanup treat a stale pending action.
      await this.lapse(streamId, undefined, job.createdAt);
      return false;
    }
    // A stored Responses decision met its deadline at reservation, before queue delivery.
    if (responseReservedAt != null) {
      if (
        job.endpoint !== 'responses' ||
        expectedCreatedAt == null ||
        expectedProviderExecutionId == null ||
        expectedActionId !== job.pendingAction.actionId ||
        !Number.isSafeInteger(responseReservedAt) ||
        responseReservedAt <= 0 ||
        job.pendingAction.expiresAt == null ||
        !Number.isSafeInteger(job.pendingAction.expiresAt) ||
        responseReservedAt >= job.pendingAction.expiresAt
      ) {
        return false;
      }
    } else if (isPendingActionExpired(job)) {
      // Target the exact record observed as expired. If the caller didn't pin an
      // actionId, fall back to the one just read — otherwise a concurrent
      // resume + re-pause for a new action could let this expire abort it.
      await this.lapse(streamId, expectedActionId ?? job.pendingAction.actionId, job.createdAt);
      return false;
    }
    /** Translate the resuming owner's transient quote-capability assertion
     * into its execution-bound marker (see `steerQuotesExecutionId`). A
     * legacy resumer never reaches this code — its execution rewrite alone
     * invalidates the previous owner's marker. */
    let epoch: number | undefined;
    if (job.providerWritesFenced) {
      if (expectedActionId != null && job.pendingAction.actionId !== expectedActionId) return false;
      if (
        !job.providerExecutionId ||
        !resumePatch?.providerExecutionId ||
        resumePatch.providerExecutionId === job.providerExecutionId
      )
        return false;
      epoch = (job.providerWriteEpoch ?? generationWriteEpoch(job.createdAt)) + 1;
      if (!Number.isSafeInteger(epoch) || epoch >= generationWriteEpoch(job.createdAt + 1))
        return false;
      if (job.providerDrained !== true && !(await this.waitForDrain(job, job.providerExecutionId)))
        return false;
      if (!(await this.callbacks.revokePausedWrites?.(job, epoch))) return false;
    }
    const { steerQuotesCapable, toolDecisions, toolInputs, ...ownerPatch } = resumePatch ?? {};
    const resolvedToolApprovals = appendResolvedToolApprovals(
      job.resolvedToolApprovals,
      job.pendingAction,
      toolDecisions,
    );
    const resolvedToolInputs = appendResolvedToolInputs(
      job.resolvedToolInputs,
      job.pendingAction,
      toolInputs,
    );
    const boundPatch = {
      ...ownerPatch,
      ...(resolvedToolApprovals && { resolvedToolApprovals }),
      ...(resolvedToolInputs && { resolvedToolInputs }),
      preResumeProvenance: {
        userSubmittedPaths: job.userSubmittedPaths ?? [],
        userSubmittedMessageFieldPaths: job.userSubmittedMessageFieldPaths ?? [],
      },
      ...(steerQuotesCapable === true &&
        typeof ownerPatch.providerExecutionId === 'string' && {
          steerQuotesExecutionId: ownerPatch.providerExecutionId,
        }),
    };
    /** Read before the audit: a decision that wins meanwhile clears them on a job held in memory. */
    const { actionId, expiresAt } = job.pendingAction;
    const decides = expectedActionId == null || actionId === expectedActionId;
    const settleAudit = decides
      ? await this.callbacks.auditDecision?.(job, toolDecisions)
      : undefined;
    let resumed: boolean;
    try {
      resumed = await this.store.transitionStatus(streamId, {
        from: 'requires_action',
        to: 'running',
        /** The old suspension marker must not survive into the resumed provider
         * segment. If that segment re-pauses, its canonical successor is stored
         * before a new marker is published; clearing here makes a terminal job
         * in that gap unambiguously recoverable as an unpublished re-pause.
         * Keep `a2aPausedTasks` across `requires_action -> running` so a Stop
         * arriving while the resume controller rebuilds the run can still cancel
         * the waiting remote task; a subsequent pause replaces or clears it. */
        clear: [
          'pendingAction',
          'pendingActionId',
          'agentEventSuspension',
          'providerExecutionStartedId',
          'providerExecutionOwnerId',
        ],
        // Refresh the liveness basis so a long-paused run isn't reaped as stale
        // immediately after resuming (cleanup keys off lastActiveAt).
        /** Ownership can move across replicas on resume. Owner-specific fields
         *  must change in this SAME CAS: once status is `running`, steering
         *  routes are live and may atomically inspect them. */
        patch: {
          lastActiveAt: Date.now(),
          ...boundPatch,
          ...(epoch != null && { providerWriteEpoch: epoch }),
        },
        expectActionId: expectedActionId,
        expectCreatedAt: job.createdAt,
        expectProviderExecutionId:
          job.fixedScheduleToken || job.providerWritesFenced
            ? job.providerExecutionId
            : expectedProviderExecutionId,
        /** The audit may have waited for its store since the expiry was checked. */
        notAfterMs: responseReservedAt == null ? expiresAt : undefined,
      });
    } catch (error) {
      if (!(error instanceof JobStatusTransitionDeadlineError)) throw error;
      void settleAudit?.(false);
      await this.lapse(streamId, actionId, job.createdAt);
      return false;
    }
    void settleAudit?.(resumed);
    if (resumed) {
      const scope: [fenced?: true] = epoch == null ? [] : [true];
      await this.callbacks.onResumed?.(streamId, job.createdAt, ...scope);
    }
    return resumed;
  }

  private lapse(streamId: string, actionId: string | undefined, createdAt: number) {
    return this.callbacks.lapse != null
      ? this.callbacks.lapse(streamId, actionId, createdAt)
      : this.expire(streamId, actionId, createdAt);
  }

  /**
   * `requires_action → aborted`: the edge that fires when no decision arrives
   * in time. Previously undefined; now an explicit, idempotent terminal
   * transition. Returns `true` to the single caller that expired it. Honors
   * `expectedActionId` for the same stale-decision protection as `resolve`.
   */
  async expire(
    streamId: string,
    expectedActionId?: string,
    expectedCreatedAt?: number,
  ): Promise<boolean> {
    return (await this.expireWithIdentity(streamId, expectedActionId, expectedCreatedAt)) != null;
  }

  /**
   * Expires the observed approval and returns the winning terminal snapshot.
   * Callers that run host lifecycle hooks get the trusted pre-CAS metadata plus
   * the exact status/error/completion fields committed by this transition,
   * without a racy post-transition read (the terminal TTL may remove the hash).
   */
  async expireWithIdentity(
    streamId: string,
    expectedActionId?: string,
    expectedCreatedAt?: number,
    options?: { markHostActionPending?: boolean },
  ): Promise<SerializableJobData | null> {
    const job = await this.waitForPausePersistence(streamId, expectedCreatedAt);
    if (
      !job ||
      job.status !== 'requires_action' ||
      (expectedCreatedAt != null && job.createdAt !== expectedCreatedAt)
    ) {
      return null;
    }
    const createdAt = job.createdAt;
    const completedAt = Date.now();
    const error = APPROVAL_EXPIRED_ERROR;
    const expiredJob: SerializableJobData = {
      ...job,
      status: 'aborted',
      error,
      completedAt,
      ...(options?.markHostActionPending === true && { terminalHostActionPending: true }),
    };
    delete expiredJob.pendingAction;
    delete expiredJob.pendingActionId;
    const ok = await this.store.transitionStatus(streamId, {
      from: 'requires_action',
      to: 'aborted',
      clear: ['pendingAction', 'pendingActionId'],
      // completedAt lets the stores' terminal-cleanup reclaim the job; without
      // it an expired approval lingers in the in-memory map indefinitely. When a host
      // action is owed, `terminalHostActionPending` retains the job (and keeps it
      // enumerable) until the adapter acknowledges — set ATOMICALLY here so a crash right
      // after this CAS still leaves the durable retry evidence.
      patch: {
        error,
        completedAt,
        ...(options?.markHostActionPending === true && { terminalHostActionPending: true }),
      },
      expectActionId:
        expectedActionId ?? (job.fixedScheduleToken ? job.pendingActionId : undefined),
      expectCreatedAt: createdAt,
      ...(job.fixedScheduleToken && { expectProviderExecutionId: job.providerExecutionId }),
    });
    if (ok) {
      this.callbacks.onExpired?.(streamId, createdAt);
      logger.debug(`[ApprovalLifecycle] expired pending review: ${streamId}`);
    }
    return ok ? expiredJob : null;
  }
}

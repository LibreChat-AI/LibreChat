import { randomUUID } from 'node:crypto';
import { logger } from '@librechat/data-schemas';
import { ApprovalEvents } from 'librechat-data-provider';
import { setTimeout as delay } from 'node:timers/promises';
import type { Agents } from 'librechat-data-provider';
import type { ApprovalPauseOptions } from '~/stream/ApprovalLifecycle';
import type { GenerationJobManagerClass } from '~/stream';
import type { TurnContextPin } from '../turnContext/pin';
import type { GenerationJob } from '~/types/stream';
import type { LiveAnswer } from './live';
import { GenerationJobManager, GenerationAdmissionDeniedError } from '~/stream';
import { toClientPendingAction } from '../hitl/policy';
import { getSafeErrorMetadata } from '~/utils/errors';
import { getRunTicketId } from '../host/context';
import { createLiveAnswer } from './live';

const ACCOUNT_DELETION_ERROR = 'Account deletion is in progress';
const REMOTE_EXECUTION_ERROR = 'Remote agent execution failed';
/** Interval between liveness touches while a remote execution is running (stale timeout is 20m). */
const HEARTBEAT_INTERVAL_MS = 60_000;
/** Wait before the one further try to read a pause, or to have pages connect again. */
const PAUSE_RETRY_MS = 100;

export class AgentExecutionAdmissionError extends Error {
  readonly code: 'ACCOUNT_DELETION_IN_PROGRESS' | 'RUN_REPLACED' | 'RUN_ALREADY_ADMITTED';
  readonly status = 409;

  constructor(message: string, code: AgentExecutionAdmissionError['code']) {
    super(message);
    this.name = 'AgentExecutionAdmissionError';
    this.code = code;
  }
}

export interface AgentExecutionEnrollmentParams {
  runId: string;
  userId: string;
  conversationId: string;
  agentId: string;
  protocol: 'chat.completions' | 'responses';
  isPrincipalActive: (userId: string) => Promise<boolean>;
  clientRequestId?: string;
  retainTerminalPersistence?: true;
  /** Request a rendering outcome captured before transient generation cleanup. */
  captureTerminalOutcome?: true;
}

export interface AgentExecutionEnrollmentDeps {
  manager: GenerationJobManagerClass;
}

export async function waitForAgentExecutionWrites<T>(writes: readonly Promise<T>[]): Promise<void> {
  const results = await Promise.allSettled(writes);
  const failure = results.find((result) => result.status === 'rejected');
  if (failure?.status === 'rejected') {
    throw failure.reason ?? new Error('Required Agent persistence failed');
  }
}

export interface AgentExecutionSettlement {
  /** Required writes failed; the durable terminal identity is error, never complete. */
  persistenceError?: unknown;
}

export class AgentExecutionEnrollment {
  readonly runId: string;
  readonly createdAt: number;
  readonly signal: AbortSignal;
  /** What the pause of this run kept of its context, for the run that goes on after it. */
  readonly turnContextPin?: TurnContextPin;
  /** The answer for a page that has the chat of this run open. */
  readonly live: LiveAnswer;

  private readonly manager: GenerationJobManagerClass;
  private readonly providerExecutionId: string;
  private readonly conversationId: string;
  private watched: boolean;
  /** Whether it goes on after a pause, with an answer that is partly in its chat. */
  private readonly goesOn: boolean;
  private stopWatching?: Promise<(() => void) | undefined>;
  private continuing?: Promise<void>;
  private pausedFor?: Agents.PendingAction;
  private readonly abortController: AbortController;
  private readonly attemptController?: AbortController;
  private readonly ownerId?: string;
  private readonly retainTerminalPersistence?: true;
  private readonly captureTerminalOutcome?: true;
  private readonly trailingWrites: Promise<unknown>[] = [];
  private completionWrite?: () => Promise<void>;
  private providerStarted = false;
  private providerStartRejected = false;
  private settlement?: Promise<AgentExecutionSettlement>;
  private pendingPause?: string;
  private paused = false;
  private settledTerminalOutcome?: 'complete' | 'error' | 'aborted';
  private heartbeatTimer?: ReturnType<typeof setInterval>;
  private heartbeatInFlight = false;
  private readonly onAbort = (): void => {
    this.stopHeartbeat();
  };

  /** Rendering outcome only; this is not durable cleanup or journal authority. */
  get terminalOutcome(): 'complete' | 'error' | 'aborted' | undefined {
    return this.settledTerminalOutcome;
  }

  get isPaused(): boolean {
    return this.paused;
  }

  /** A definitive start-CAS loser owns neither terminal publication nor provider drain. */
  get isStartRejected(): boolean {
    return this.providerStartRejected;
  }

  get ownsSettlement(): boolean {
    return !this.providerStartRejected && (this.ownerId == null || this.providerStarted);
  }

  constructor(
    manager: GenerationJobManagerClass,
    job: GenerationJob,
    private readonly failureMessage: string = REMOTE_EXECUTION_ERROR,
    options: {
      ownerId?: string;
      retainTerminalPersistence?: true;
      captureTerminalOutcome?: true;
    } = {},
  ) {
    const providerExecutionId = job.metadata.providerExecutionId;
    if (!providerExecutionId) {
      throw new Error('Agent execution enrollment is missing its provider identity');
    }
    this.manager = manager;
    this.ownerId = options.ownerId;
    this.retainTerminalPersistence = options.retainTerminalPersistence;
    this.captureTerminalOutcome = options.captureTerminalOutcome;
    this.runId = job.streamId;
    this.createdAt = job.createdAt;
    this.turnContextPin = job.metadata.turnContextPin;
    this.providerExecutionId = providerExecutionId;
    this.conversationId = job.metadata.conversationId ?? job.streamId;
    this.live = createLiveAnswer({ manager, runId: this.runId, createdAt: this.createdAt });
    this.abortController = job.abortController;
    this.attemptController = this.ownerId == null ? undefined : new AbortController();
    this.signal =
      this.attemptController == null
        ? job.abortController.signal
        : AbortSignal.any([job.abortController.signal, this.attemptController.signal]);
    /** This one goes on after a pause. Whether a page that follows it now is told of its end does
     *  not depend on what is known here of the time before. */
    this.watched = job.metadata.writesChat === true;
    this.goesOn = this.watched;
  }

  private listen(): Promise<unknown> {
    return (this.stopWatching ??= this.manager
      .onWatched(this.runId, this.createdAt, () => {
        this.watched = true;
        this.live.release();
      })
      .catch((error) => {
        logger.warn(
          '[AgentExecutionEnrollment] The answer cannot be followed:',
          getSafeErrorMetadata(error),
        );
        return undefined;
      }));
  }

  private unwatch(): void {
    this.live.close();
    void this.stopWatching?.then((stop) => stop?.());
  }

  abort(reason?: unknown): void {
    this.stopHeartbeat();
    if (this.attemptController) {
      this.attemptController.abort(reason);
      if (!this.providerStarted) return;
    }
    this.abortController.abort(reason);
  }

  track<T>(write: Promise<T>): Promise<T> {
    if (this.settlement) {
      throw new Error('Agent execution enrollment is already settling');
    }
    this.trailingWrites.push(write);
    void write.catch(() => undefined);
    return write;
  }

  /** Whether the response has ended, in whatever process. A pause is not an end. */
  async isOver(): Promise<boolean> {
    const job = await this.manager.getJob(this.runId);
    return (
      job?.createdAt !== this.createdAt || ['complete', 'error', 'aborted'].includes(job.status)
    );
  }

  /** Keeps the answer for a page that opens the chat. Call before the model answers. */
  openAnswer(): void {
    this.live.open();
    void this.listen();
  }

  /** After a pause: goes on with the answer where the pause left it, for the pages that have the
   *  chat open and those that come. Does nothing for another run. Call before the run goes on,
   *  which does not wait for it. */
  continueAnswer(): void {
    if (!this.goesOn || this.continuing) return;
    this.live.open();
    this.continuing = this.readBefore().catch((error) => {
      this.live.close();
      logger.warn(
        '[AgentExecutionEnrollment] The answer after a pause cannot be followed:',
        getSafeErrorMetadata(error),
      );
    });
  }

  private async readBefore(): Promise<void> {
    const before = await this.manager.getResumeState(this.runId, this.createdAt, {
      keepSlots: true,
    });
    this.live.seed({ content: before?.aggregatedContent ?? [], steps: before?.runSteps ?? [] });
    /** Pages that came before the pause or in it do not come again. */
    await this.listen();
    if (await this.manager.hasActiveSubscriber(this.runId, this.createdAt)) this.live.release();
  }

  /** Tells open pages that this run writes into its chat, once the chat can show its question. */
  async announceChat(questionId?: string): Promise<void> {
    await this.stopWatching;
    await this.manager.updateMetadata(
      this.runId,
      { writesChat: true, ...(questionId && { questionId }) },
      this.createdAt,
    );
  }

  async beginProviderExecution(): Promise<void> {
    if (this.providerStarted) {
      throw new Error('Agent provider execution has already started');
    }
    if (this.signal.aborted) {
      throw new AgentExecutionAdmissionError(
        'Agent execution stopped before provider startup',
        'RUN_REPLACED',
      );
    }
    let started: boolean;
    try {
      started =
        this.ownerId == null
          ? await this.manager.beginProviderExecution(
              this.runId,
              this.createdAt,
              this.providerExecutionId,
            )
          : await this.manager.beginProviderExecution(
              this.runId,
              this.createdAt,
              this.providerExecutionId,
              this.ownerId,
            );
    } catch (error) {
      /** Legacy enrollment owns its unique segment. A resumed attempt instead needs its
       * exact start receipt; the manager reconciles that receipt before returning success.
       * An unresolved failure is not authority to terminalize or drain another attempt. */
      if (this.ownerId == null) this.providerStarted = true;
      else this.providerStartRejected = true;
      throw error;
    }
    if (!started) {
      this.providerStartRejected = true;
      throw new AgentExecutionAdmissionError(
        'Agent execution stopped before provider startup',
        'RUN_REPLACED',
      );
    }
    this.providerStarted = true;
    if (this.signal.aborted) {
      this.abortController.abort(this.signal.reason);
      throw new AgentExecutionAdmissionError(
        'Agent execution stopped before provider startup',
        'RUN_REPLACED',
      );
    }
    this.startHeartbeat();
  }

  /** The SDK checkpoint must already be durable; persist its unfinished turn behind the shared barrier. */
  async pauseForReview(
    action: Agents.PendingAction,
    persist: () => Promise<void>,
    options: Omit<
      ApprovalPauseOptions,
      'expectedCreatedAt' | 'expectedProviderExecutionId' | 'persistencePending'
    > = {},
  ): Promise<boolean> {
    if (this.settlement || this.pendingPause || !this.providerStarted)
      throw new Error('Agent execution cannot publish another pause');
    if (this.manager.getJobStore().providerGuardedStatusTransitions !== true)
      throw new Error('Agent review requires provider-guarded status transitions');
    if (this.signal.aborted) return false;
    const job = await this.manager.getJob(this.runId);
    if (
      job?.createdAt !== this.createdAt ||
      job.status !== 'running' ||
      job.metadata.providerExecutionId !== this.providerExecutionId
    )
      return false;
    if (
      action.streamId !== this.runId ||
      action.responseMessageId !== this.runId ||
      action.conversationId !== job.metadata.conversationId ||
      !action.actionId
    )
      throw new Error('Agent approval identity changed');
    const pauseOptions = {
      ...options,
      expectedCreatedAt: this.createdAt,
      expectedProviderExecutionId: this.providerExecutionId,
      persistencePending: true,
    };
    let published: boolean;
    try {
      published = await this.manager.approvals.pause(this.runId, action, pauseOptions);
    } catch (error) {
      // A lost CAS acknowledgement is not permission to publish a second action.
      if (
        !(await this.manager.approvals.ownsPausePersistence(
          this.runId,
          action.actionId,
          this.createdAt,
          this.providerExecutionId,
        ))
      )
        throw error;
      published = true;
    }
    if (!published) return false;
    this.pendingPause = action.actionId;
    this.pausedFor = action;
    this.stopHeartbeat();
    try {
      if (
        !(await this.manager.approvals.ownsPausePersistence(
          this.runId,
          action.actionId,
          this.createdAt,
          this.providerExecutionId,
        ))
      )
        throw new Error('Agent approval persistence ownership changed');
      await persist();
    } catch (error) {
      await this.manager.failPausePersistence(
        this.runId,
        action.actionId,
        REMOTE_EXECUTION_ERROR,
        this.createdAt,
        this.providerExecutionId,
      );
      throw error;
    }
    return true;
  }

  beginTerminalPublication(): (() => void) | undefined {
    if (this.retainTerminalPersistence && this.ownsSettlement)
      return this.manager.beginTerminalPublication(this.runId);
  }

  settle(error?: unknown): Promise<AgentExecutionSettlement> {
    this.stopHeartbeat();
    this.settlement ??= this.settleInternal(error).finally(() => this.unwatch());
    return this.settlement;
  }

  private startHeartbeat(): void {
    if (
      this.heartbeatTimer != null ||
      this.settlement != null ||
      this.pendingPause != null ||
      this.signal.aborted ||
      typeof this.manager.touchJob !== 'function'
    ) {
      return;
    }
    this.signal.addEventListener('abort', this.onAbort, { once: true });
    this.heartbeatTimer = setInterval(() => {
      this.tickHeartbeat();
    }, HEARTBEAT_INTERVAL_MS);
    this.heartbeatTimer.unref?.();
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer != null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    this.signal.removeEventListener('abort', this.onAbort);
  }

  private tickHeartbeat(): void {
    if (
      this.heartbeatInFlight ||
      this.heartbeatTimer == null ||
      this.settlement != null ||
      this.pendingPause != null ||
      this.signal.aborted
    ) {
      return;
    }
    this.heartbeatInFlight = true;
    void Promise.resolve()
      .then(() => this.manager.touchJob(this.runId, this.createdAt))
      .then(
        (touched) => {
          if (touched === false) {
            this.stopHeartbeat();
          }
        },
        (error) => {
          if (this.settlement == null && !this.signal.aborted) {
            logger.warn(
              '[AgentExecutionEnrollment] Failed to refresh job liveness:',
              getSafeErrorMetadata(error),
            );
          }
        },
      )
      .finally(() => {
        this.heartbeatInFlight = false;
      });
  }

  trackCompletionWrite(write: () => Promise<void>): void {
    this.completionWrite = write;
  }

  /** Bind tracked persistence to this attempt; this witness is not terminal or drain authority. */
  getPersistenceIdentity(): {
    generationCreatedAt: number;
    providerExecutionId: string;
    ownerId?: string;
  } {
    if (!this.ownsSettlement || !this.providerStarted || this.pendingPause || this.isPaused)
      throw new Error('Agent persistence ownership is unavailable');
    return {
      generationCreatedAt: this.createdAt,
      providerExecutionId: this.providerExecutionId,
      ...(this.ownerId == null ? {} : { ownerId: this.ownerId }),
    };
  }

  /** The journal may retain this proof after the generation's transient job expires. */
  async confirmTerminalIdentity(): Promise<{
    generationCreatedAt: number;
    providerExecutionId: string;
    ownerId?: string;
    outcome: 'complete' | 'error' | 'aborted';
  }> {
    if (!this.settlement || !this.ownsSettlement || this.isPaused)
      throw new Error('Agent terminal ownership is unavailable');
    await this.settlement;
    const job = await this.manager.getJob(this.runId);
    if (
      !job ||
      job.createdAt !== this.createdAt ||
      job.metadata.providerExecutionId !== this.providerExecutionId ||
      job.metadata.providerDrained !== true ||
      ['running', 'requires_action'].includes(job.status) ||
      (this.ownerId != null && job.metadata.providerExecutionOwnerId !== this.ownerId)
    )
      throw new Error('Agent terminal settlement could not be confirmed');
    let outcome: 'complete' | 'error' | 'aborted' = 'complete';
    if (job.status === 'aborted') outcome = 'aborted';
    else if (job.status === 'error') outcome = 'error';
    return {
      generationCreatedAt: this.createdAt,
      providerExecutionId: this.providerExecutionId,
      outcome,
      ...(this.ownerId == null ? {} : { ownerId: this.ownerId }),
    };
  }

  private complete(error?: unknown): Promise<boolean> {
    const args = [
      this.runId,
      error == null ? undefined : this.failureMessage,
      this.createdAt,
    ] as const;
    let beforeTerminalCleanup = error == null ? this.completionWrite : undefined;
    if (error == null && !this.retainTerminalPersistence && (this.watched || this.stopWatching)) {
      const write = this.completionWrite;
      beforeTerminalCleanup = async () => {
        await write?.();
        /** Asked only now: a page may have come while the run was ending. */
        if (this.watched) this.tellEnd();
      };
    }
    if (this.manager.getJobStore().providerGuardedStatusTransitions !== true)
      return beforeTerminalCleanup
        ? this.manager.completeJob(...args, { beforeTerminalCleanup })
        : this.manager.completeJob(...args);
    return this.manager.completeJob(...args, {
      expectedProviderExecutionId: this.providerExecutionId,
      persistencePending: this.retainTerminalPersistence,
      ...(beforeTerminalCleanup && { beforeTerminalCleanup }),
    });
  }

  private async settleInternal(error?: unknown): Promise<AgentExecutionSettlement> {
    if (!this.ownsSettlement || !this.pendingPause || error != null) this.live.close();
    if (!this.ownsSettlement) {
      await waitForAgentExecutionWrites(this.trailingWrites);
      return {};
    }
    if (this.pendingPause && error == null) return this.settlePause(this.pendingPause);
    if (this.pendingPause) {
      try {
        await this.manager.failPausePersistence(
          this.runId,
          this.pendingPause,
          REMOTE_EXECUTION_ERROR,
          this.createdAt,
          this.providerExecutionId,
        );
      } catch (pauseError) {
        await Promise.allSettled(this.trailingWrites);
        this.manager.abandonProviderExecution(this.runId, this.createdAt, this.providerExecutionId);
        throw pauseError;
      }
    }
    let persistenceError: unknown;
    try {
      await waitForAgentExecutionWrites(this.trailingWrites);
    } catch (writeError) {
      persistenceError = writeError;
    }
    const effectiveError = error ?? persistenceError;
    let terminalError: unknown;
    try {
      await this.complete(effectiveError);
    } catch (settleError) {
      terminalError = settleError;
    }

    /** A failed terminal write is not allowed to become a drained running job. Retry
     * after trailing persistence settles; if another terminal owner won meanwhile,
     * exact-generation readback is the idempotent success receipt. */
    if (terminalError != null) {
      try {
        const completed = await this.complete(effectiveError);
        if (!completed) {
          const job = await this.manager.getJob(this.runId);
          if (
            job?.createdAt !== this.createdAt ||
            job.metadata.providerExecutionId !== this.providerExecutionId ||
            (this.ownerId != null && job.metadata.providerExecutionOwnerId !== this.ownerId) ||
            job.status === 'running' ||
            job.status === 'requires_action'
          ) {
            throw terminalError;
          }
        }
        terminalError = undefined;
      } catch (retryError) {
        terminalError = retryError;
      }
    }

    let terminalOutcome: 'complete' | 'error' | 'aborted' | undefined;
    let outcomeError: unknown;
    if (this.captureTerminalOutcome && this.providerStarted && terminalError == null) {
      try {
        const terminal = await this.manager.getJob(this.runId);
        if (
          terminal?.createdAt !== this.createdAt ||
          terminal.metadata.providerExecutionId !== this.providerExecutionId ||
          (this.ownerId != null && terminal.metadata.providerExecutionOwnerId !== this.ownerId) ||
          (terminal.status !== 'complete' &&
            terminal.status !== 'error' &&
            terminal.status !== 'aborted')
        )
          throw new Error('Agent terminal outcome could not be confirmed');
        terminalOutcome = terminal.status;
      } catch (error) {
        // Disposition readback cannot strand an already-finished provider's drain tracker.
        outcomeError = error;
      }
    }
    let drainError: unknown;
    if (this.providerStarted && terminalError != null) {
      /** Provider work and trailing writes have settled, but terminalization gave up, so no
       *  drain marker is published on purpose — a successor must still see the truth. The
       *  shutdown tracker has no other path to release, though; abandon it explicitly or it
       *  outlives this run and every later graceful shutdown waits its full budget on it. */
      this.manager.abandonProviderExecution(this.runId, this.createdAt, this.providerExecutionId);
    }
    if (this.providerStarted && terminalError == null) {
      try {
        const args = [this.runId, this.createdAt, this.providerExecutionId] as const;
        const drained = await (this.retainTerminalPersistence
          ? this.manager.markProviderExecutionDrained(...args, true)
          : this.manager.markProviderExecutionDrained(...args));
        if (!drained) {
          throw new Error('Agent provider execution drain could not be confirmed');
        }
      } catch (error) {
        drainError = error;
      }
    }

    if (terminalError != null) {
      throw terminalError;
    }
    if (drainError != null) {
      throw drainError;
    }
    if (persistenceError != null) {
      const terminal = await this.manager.getJob(this.runId);
      if (
        terminal?.createdAt !== this.createdAt ||
        terminal.metadata.providerExecutionId !== this.providerExecutionId ||
        !['error', 'aborted'].includes(terminal.status)
      )
        throw new Error('Agent failed execution outcome could not be confirmed');
    }
    if (outcomeError != null) throw outcomeError;
    this.settledTerminalOutcome = terminalOutcome;
    return persistenceError == null ? {} : { persistenceError };
  }

  /** For a background response, whose answer reaches its chat only after the run has settled, and
   *  whose stream says nothing of its end by itself. */
  endAnswer(): void {
    if (this.watched && this.retainTerminalPersistence && !this.paused) this.tellEnd();
  }

  /** The pages that follow the run read its chat again. */
  private tellEnd(): void {
    void this.manager.endWatch(this.runId, this.createdAt, this.conversationId).catch((error) => {
      logger.warn(
        '[AgentExecutionEnrollment] Failed to tell an open chat that its answer is stored:',
        getSafeErrorMetadata(error),
      );
    });
  }

  /** Tells the pages that follow that the run waits. One that joined while the run went on
   * reads nothing by itself, so where the pause may not have reached it, pages connect again.
   * A page shows an action once however often it is sent. */
  private async showPause(): Promise<void> {
    if ((!this.stopWatching && !this.goesOn) || !this.pausedFor) return;
    try {
      if (this.watched || (await this.hasFollower())) {
        // Resuming keeps the generation timestamp, but retires this action.
        const current = await this.retried(() => this.manager.approvals.peek(this.runId));
        if (current?.actionId !== this.pausedFor.actionId) return;
        await this.manager.emitChunk(
          this.runId,
          {
            event: ApprovalEvents.ON_PENDING_ACTION,
            data: { ...toClientPendingAction(current) },
          },
          { expectedCreatedAt: this.createdAt, optional: true },
        );
        return;
      }
    } catch (error) {
      logger.warn(
        '[AgentExecutionEnrollment] Failed to tell an open chat that its run waits:',
        getSafeErrorMetadata(error),
      );
    }
    /** No follower is known, as after a lost lease claim with the watch signal still in flight,
     * or the pause could not be confirmed or sent. Connecting again never shows one that is over. */
    await this.retried(() => this.manager.reconnectPages(this.runId, this.createdAt)).catch(
      (error) => {
        logger.warn(
          '[AgentExecutionEnrollment] Failed to have an open chat connect again:',
          getSafeErrorMetadata(error),
        );
      },
    );
  }

  private hasFollower(): Promise<boolean> {
    return this.manager.hasActiveSubscriber(this.runId, this.createdAt).catch((error) => {
      logger.warn(
        '[AgentExecutionEnrollment] Failed to look for an open chat:',
        getSafeErrorMetadata(error),
      );
      return true;
    });
  }

  private async retried<T>(task: () => Promise<T>): Promise<T> {
    try {
      return await task();
    } catch {
      await delay(PAUSE_RETRY_MS);
      return task();
    }
  }

  private async settlePause(actionId: string): Promise<AgentExecutionSettlement> {
    try {
      await waitForAgentExecutionWrites(this.trailingWrites);
      /** Before the pause can be answered: the run that goes on reads it from the stream. */
      await this.continuing;
      await this.live.flush();
      const job = await this.manager.getJob(this.runId);
      if (
        job?.createdAt !== this.createdAt ||
        job.metadata.providerExecutionId !== this.providerExecutionId ||
        !(await this.manager.approvals.ownsPausePersistence(
          this.runId,
          actionId,
          this.createdAt,
          this.providerExecutionId,
        ))
      )
        throw new Error('Agent approval settlement ownership changed');
      if (
        !(await this.manager.markProviderExecutionDrained(
          this.runId,
          this.createdAt,
          this.providerExecutionId,
        ))
      )
        throw new Error('Agent approval provider drain could not be confirmed');
      let releaseError: unknown;
      let released = false;
      try {
        released = await this.manager.approvals.finishPausePersistence(
          this.runId,
          actionId,
          this.createdAt,
          this.providerExecutionId,
        );
      } catch (error) {
        releaseError = error;
      }
      if (!released) {
        const current = await this.manager.getJobStore().getJob(this.runId);
        if (
          current?.createdAt !== this.createdAt ||
          current.status !== 'requires_action' ||
          current.providerExecutionId !== this.providerExecutionId ||
          current.providerExecutionOwnerId !== this.ownerId ||
          current.providerDrained !== true ||
          current.terminalPersistencePending === true ||
          current.pendingActionId !== actionId ||
          current.pendingAction?.actionId !== actionId
        )
          throw releaseError ?? new Error('Agent approval persistence could not be confirmed');
      }
      this.paused = true;
      void this.showPause();
      return {};
    } catch (error) {
      try {
        await this.manager.failPausePersistence(
          this.runId,
          actionId,
          REMOTE_EXECUTION_ERROR,
          this.createdAt,
          this.providerExecutionId,
        );
        // Recovery may already have terminalized the same pause. Draining the exact
        // generation/provider is still required after all trailing writes settle.
        const drained = await this.manager.markProviderExecutionDrained(
          this.runId,
          this.createdAt,
          this.providerExecutionId,
          this.retainTerminalPersistence,
        );
        if (!drained) throw error;
        const terminal = await this.manager.getJob(this.runId);
        if (
          terminal?.createdAt !== this.createdAt ||
          terminal.metadata.providerExecutionId !== this.providerExecutionId ||
          !['error', 'aborted'].includes(terminal.status)
        )
          throw error;
        return { persistenceError: error };
      } finally {
        this.manager.abandonProviderExecution(this.runId, this.createdAt, this.providerExecutionId);
      }
    }
  }
}

export async function enrollAgentExecution(
  params: AgentExecutionEnrollmentParams,
  deps: AgentExecutionEnrollmentDeps = { manager: GenerationJobManager },
): Promise<AgentExecutionEnrollment> {
  const { runId, userId, conversationId, agentId, protocol, isPrincipalActive } = params;
  if (
    params.retainTerminalPersistence &&
    deps.manager.getJobStore().providerTerminalPersistence !== true
  )
    throw new Error('Agent terminal persistence barrier is unavailable');
  const claim =
    params.clientRequestId == null
      ? undefined
      : await deps.manager.claimGeneration(userId, params.clientRequestId, runId, conversationId);
  if (claim && !claim.claimed)
    throw new AgentExecutionAdmissionError(
      'Agent execution was already admitted',
      'RUN_ALREADY_ADMITTED',
    );
  let job: GenerationJob;
  const runTicketId = getRunTicketId();
  try {
    /** The principal predicate replaces the default guard, so admission is one post-commit read
     * and a refused run takes the manager's retire-and-purge path. */
    job = await deps.manager.createJob(runId, userId, conversationId, {
      ...(claim
        ? {
            idempotencyClientRequestId: params.clientRequestId,
            idempotencyClaimToken: claim.existing?.claimToken,
          }
        : {}),
      admissionCheck: isPrincipalActive,
      initialMetadata: {
        agent_id: agentId,
        endpoint: protocol,
        model: agentId,
        responseMessageId: runId,
        ...(params.retainTerminalPersistence && { terminalPersistenceOwner: 'external' as const }),
        ...(runTicketId && { runTicketId }),
      },
    });
  } catch (error) {
    if (claim && params.clientRequestId != null)
      await deps.manager.releaseGeneration(userId, params.clientRequestId, runId, claim.existing);
    if (error instanceof GenerationAdmissionDeniedError) {
      throw new AgentExecutionAdmissionError(
        ACCOUNT_DELETION_ERROR,
        'ACCOUNT_DELETION_IN_PROGRESS',
      );
    }
    throw error;
  }

  return new AgentExecutionEnrollment(deps.manager, job, undefined, {
    retainTerminalPersistence: params.retainTerminalPersistence,
    captureTerminalOutcome: params.captureTerminalOutcome,
  });
}
export interface ResumedAgentExecutionIdentity {
  generationCreatedAt: number;
  providerExecutionId: string;
}

/** Reuse an already resolved job; never replace its epoch or claim a fresh conversation. */
export async function enrollResumedAgentExecution(
  params: AgentExecutionEnrollmentParams & ResumedAgentExecutionIdentity & { tenantId?: string },
  deps: AgentExecutionEnrollmentDeps = { manager: GenerationJobManager },
): Promise<AgentExecutionEnrollment> {
  if (!(await params.isPrincipalActive(params.userId)))
    throw new AgentExecutionAdmissionError(ACCOUNT_DELETION_ERROR, 'ACCOUNT_DELETION_IN_PROGRESS');
  const job = await deps.manager.getJob(params.runId);
  if (
    deps.manager.getJobStore().providerStartOwnership !== true ||
    (params.retainTerminalPersistence &&
      deps.manager.getJobStore().providerTerminalPersistence !== true) ||
    !job ||
    job.status !== 'running' ||
    job.createdAt !== params.generationCreatedAt ||
    job.metadata.userId !== params.userId ||
    job.metadata.tenantId !== params.tenantId ||
    job.metadata.agent_id !== params.agentId ||
    job.metadata.conversationId !== params.conversationId ||
    job.metadata.endpoint !== params.protocol ||
    job.metadata.responseMessageId !== params.runId ||
    job.metadata.providerExecutionId !== params.providerExecutionId ||
    Boolean(params.retainTerminalPersistence) !==
      (job.metadata.terminalPersistenceOwner === 'external')
  )
    throw new AgentExecutionAdmissionError(
      'Resumed agent execution identity changed',
      'RUN_REPLACED',
    );
  return new AgentExecutionEnrollment(deps.manager, job, undefined, {
    ownerId: randomUUID(),
    retainTerminalPersistence: params.retainTerminalPersistence,
    captureTerminalOutcome: params.captureTerminalOutcome,
  });
}

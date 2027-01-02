import { logger } from '@librechat/data-schemas';
import type { ResponseOwner, StoredResponseRecord } from '@librechat/data-schemas';
import type { ResponseCancellationDependencies, ResponseCompletionRecord } from './completion';
import type { GenerationJobManagerClass } from '~/stream/GenerationJobManager';
import type { OwnerTextFactory } from '~/protection/private/owner';
import type { ResponseCheckpointIdentity } from './checkpoint';
import type { A2APausedTask } from '../a2a/model';
import type { ResponseError } from './types';
import {
  createResponseCompletion,
  createResponseExecutionRelease,
  requestResponseCancellation,
  createResponseExecutionConfirmation,
} from './completion';
import { buildPendingBackgroundResponse } from './background';
import { isReviewExpired, REVIEW_EXPIRED } from './expiry';
import { getSafeErrorMetadata } from '~/utils/errors';
import { parseA2APausedTasks } from '../a2a/run';
import { responseTenantId } from './scope';
import { pausedOutput } from './segments';

/** What the end of a lost run says to its caller. */
export const RUN_LOST: ResponseError = {
  type: 'server_error',
  code: 'execution_failed',
  message: 'The server stopped before the Agent finished this request.',
};

/** Why a run is ended for its caller, where its owner did not stop it. */
type Ending = { error: ResponseError; lost?: boolean };

export interface ResponseRetirementDependencies extends ResponseCancellationDependencies {
  getOwnerText?: OwnerTextFactory;
  jobs: Pick<
    GenerationJobManagerClass,
    'getJob' | 'abortJob' | 'endWatch' | 'finishProviderTerminalPersistence'
  >;
  /** Required before a durably paused response may publish cancellation. Must be idempotent. */
  cleanupCheckpoint?: (
    record: ResponseCheckpointIdentity,
    checkpointNamespace: string,
  ) => Promise<void>;
  recoverTerminal?: (record: StoredResponseRecord) => Promise<ResponseCompletionRecord>;
  /** Frees what a saved decision holds for a worker that may never come. Must not throw. */
  releaseDecision?: (record: StoredResponseRecord) => Promise<void>;
  /** Tells paused remote A2A agents to cancel their task when a review stops or expires. */
  cancelPausedA2A?: (tasks: readonly A2APausedTask[], record: StoredResponseRecord) => void;
  /** Proof that the process of a run without a job here is gone. Left out, no run is lost. */
  isProcessGone?: (processId: string) => Promise<boolean>;
  /** Has the key run record of an accepted answer end with its lost response. */
  claimKeyRun?: (user: string, runId: string, processId: string) => Promise<void>;
  now?: () => number;
}

function readReviewA2APausedTasks(
  review: StoredResponseRecord['review'],
): A2APausedTask[] | undefined {
  if (!review?.pendingActionJSON) return undefined;
  try {
    const action: unknown = JSON.parse(review.pendingActionJSON);
    if (action == null || typeof action !== 'object' || !('a2aPausedTasks' in action)) {
      return undefined;
    }
    return parseA2APausedTasks((action as { a2aPausedTasks?: unknown }).a2aPausedTasks);
  } catch {
    return undefined;
  }
}

/** A delivery the queue gave up: why, and the response as it was when that was decided. */
export interface RefusedDelivery {
  record: StoredResponseRecord;
  error: ResponseError;
  /** Its run did start, in a process that is gone, so nobody else ends it. */
  lost?: boolean;
}

const terminal = (record: StoredResponseRecord) =>
  ['completed', 'failed', 'incomplete', 'cancelled'].includes(record.status);

/** Internal cleanup authority: may stop one owned response, never execute or disclose its output. */
export function createResponseRetirement(deps: ResponseRetirementDependencies): (
  owner: ResponseOwner,
  responseId: string,
  confirmRestartOrphan?: (record: StoredResponseRecord) => Promise<boolean>,
  /** Ends the response as failed, unless its run did start or its owner stopped it. */
  refusal?: RefusedDelivery,
) => Promise<'stopped' | 'pending'> {
  const recover =
    deps.recoverTerminal ??
    createResponseCompletion({
      getOwnerText: deps.getOwnerText,
      storage: deps.storage,
      confirmExecution: createResponseExecutionConfirmation(deps.jobs),
      cleanupCheckpoint:
        deps.cleanupCheckpoint ??
        (async () => {
          throw new Error('Response checkpoint cleanup unavailable');
        }),
      releaseExecution: createResponseExecutionRelease(deps.jobs),
    }).finish;
  async function retiredAuthority(owner: ResponseOwner, responseId: string) {
    // Durable live receipts must not depend on transient job availability.
    const canonical = await deps.storage.readCleanupIdentity(owner, responseId);
    if (
      canonical &&
      !canonical.retirement &&
      !(canonical.expiredAt && canonical.expiredAt.getTime() <= (deps.now ?? Date.now)())
    )
      return null;
    const job = await deps.jobs.getJob(responseId);
    const retained =
      job &&
      job.metadata.userId === owner.userId &&
      responseTenantId(job.metadata.tenantId) === responseTenantId(owner.tenantId) &&
      job.metadata.endpoint === 'responses' &&
      job.metadata.responseMessageId === responseId &&
      job.metadata.agent_id &&
      job.metadata.conversationId
        ? {
            userId: job.metadata.userId,
            tenantId: job.metadata.tenantId,
            responseId,
            agentId: job.metadata.agent_id,
            conversationId: job.metadata.conversationId,
            generationCreatedAt: job.createdAt,
            checkpointNamespace: job.metadata.checkpointNamespace,
            checkpointConfigJSON: job.metadata.responseCheckpointConfigJSON,
          }
        : undefined;
    const identity = await deps.storage.readCleanupIdentity(owner, responseId, retained);
    if (
      !identity?.retirement &&
      !(identity?.expiredAt && identity.expiredAt.getTime() <= (deps.now ?? Date.now)())
    )
      return null;
    if (!job)
      return {
        identity,
        job: null,
        cleanup: async () => {},
        providerExecutionId: undefined,
        providerExecutionOwnerId: undefined,
      };
    if (
      job.createdAt !== identity.generationCreatedAt ||
      job.metadata.userId !== identity.userId ||
      responseTenantId(job.metadata.tenantId) !== responseTenantId(identity.tenantId) ||
      job.metadata.agent_id !== identity.agentId ||
      job.metadata.endpoint !== 'responses' ||
      job.metadata.conversationId !== identity.conversationId ||
      job.metadata.responseMessageId !== responseId
    )
      throw new Error('Response retirement generation changed');
    const providerExecutionId = job.metadata.providerExecutionId;
    const providerExecutionOwnerId = job.metadata.providerExecutionOwnerId;
    if (!providerExecutionId) throw new Error('Response retirement provider unavailable');
    const cleanup = async () => {
      if (identity.requiresCheckpointCleanup || identity.checkpointConfigJSON) {
        const namespace = identity.checkpointNamespace ?? job.metadata.checkpointNamespace;
        if (!namespace || !deps.cleanupCheckpoint || !identity.checkpointConfigJSON)
          throw new Error('Response checkpoint cleanup unavailable');
        await deps.cleanupCheckpoint(
          {
            ...identity,
            pendingTerminal: {
              checkpointNamespace: namespace,
              checkpointConfigJSON: identity.checkpointConfigJSON,
            },
          },
          namespace,
        );
      }
    };
    return { identity, job, cleanup, providerExecutionId, providerExecutionOwnerId };
  }
  async function finishRetired(
    owner: ResponseOwner,
    responseId: string,
    alreadyDrained = false,
  ): Promise<'stopped' | 'pending' | null> {
    const retired = await retiredAuthority(owner, responseId);
    if (!retired) return null;
    const { identity, job, cleanup, providerExecutionId, providerExecutionOwnerId } = retired;
    if (!job) return identity.generationCreatedAt == null ? 'stopped' : 'pending';
    if (!providerExecutionId) throw new Error('Response retirement provider unavailable');
    if (alreadyDrained) {
      if (
        !['complete', 'error', 'aborted'].includes(job.status) ||
        job.metadata.providerDrained !== true
      )
        throw new Error('Response retirement drain proof unavailable');
      await cleanup();
    } else {
      await deps.jobs.abortJob(responseId, {
        expectedCreatedAt: identity.generationCreatedAt,
        awaitProviderDrain: true,
        retainTerminalPersistence: true,
        beforePublish: cleanup,
      });
    }
    await createResponseExecutionRelease({
      getJob: deps.jobs.getJob.bind(deps.jobs),
      finishProviderTerminalPersistence: deps.jobs.finishProviderTerminalPersistence.bind(
        deps.jobs,
      ),
    })(
      { ...identity, status: 'cancelled' },
      { providerExecutionId, ownerId: providerExecutionOwnerId },
    );
    return 'stopped';
  }
  return async (owner, responseId, confirmRestartOrphan, refusal) => {
    let canceledA2A = false;
    const cancelPaused = (current: StoredResponseRecord | null | undefined) => {
      if (canceledA2A || !current?.review || !deps.cancelPausedA2A) return;
      const tasks = readReviewA2APausedTasks(current.review);
      if (!tasks?.length) return;
      canceledA2A = true;
      try {
        deps.cancelPausedA2A(tasks, current);
      } catch {
        // Best-effort remote cancellation must never hold up or fail retirement.
      }
    };
    const cancelStopped = (
      endedRecord: StoredResponseRecord,
      source: StoredResponseRecord = endedRecord,
    ) => {
      if (endedRecord.status === 'cancelled' || endedRecord.status === 'failed') {
        cancelPaused(source);
      }
    };
    const outcome = (
      { cancellationRequestedAt }: StoredResponseRecord,
      why: Ending | undefined = refusal,
    ) =>
      why && cancellationRequestedAt == null
        ? { status: 'failed' as const, error: why.error }
        : { status: 'cancelled' as const };
    /** What the end of a run says that was stopped or refused, and the turn it leaves in the chat.
     * What a run had written when it paused is kept if it was stopped, waited too long, or its
     * process died. */
    function ended(current: StoredResponseRecord, why: Ending | undefined = refusal) {
      const ending = outcome(current, why);
      const kept =
        ending.status === 'cancelled' || ending.error === REVIEW_EXPIRED || why?.lost === true;
      const response = {
        ...buildPendingBackgroundResponse(current),
        model: current.agentId,
        ...ending,
        ...(kept && { output: pausedOutput(current.review?.partialResponseJSON) }),
        completed_at: Math.floor((deps.now ?? Date.now)() / 1000),
      };
      return {
        status: ending.status,
        responseJSON: JSON.stringify(response),
        ...(current.review?.channelHandoffs && {
          channelHandoffs: current.review.channelHandoffs,
        }),
        ...(kept &&
          current.review?.stoppedTurnJSON != null && { turnJSON: current.review.stoppedTurnJSON }),
      };
    }
    /** The job of an expired pause is gone some time after the deadline. The review names the run
     * that paused, and its checkpoint is left to expire. */
    async function endWithoutJob(current: StoredResponseRecord): Promise<'stopped' | 'pending'> {
      if (current.generationCreatedAt == null || !current.review) return 'pending';
      const receipt = {
        generationCreatedAt: current.generationCreatedAt,
        providerExecutionId: current.review.providerExecutionId,
        ...ended(current),
      };
      const staged = await deps.storage.stageTerminal(
        owner,
        responseId,
        { execution: current, unstopped: receipt.status === 'failed' },
        receipt,
      );
      if (staged.ok && terminal(await recover(staged.record))) {
        cancelPaused(current);
        return 'stopped';
      }
      return 'pending';
    }
    /** A run whose process is gone ends here: nobody else does. A pause waits for its owner. */
    async function isLost(current: StoredResponseRecord): Promise<boolean> {
      return (
        current.processId != null &&
        !(current.review && !current.resume) &&
        deps.isProcessGone != null &&
        (await deps.isProcessGone(current.processId))
      );
    }
    async function endLost(current: StoredResponseRecord): Promise<'stopped' | 'pending'> {
      // Its answer was accepted, and its record says it still waits.
      if (current.resume && current.processId != null)
        await deps.claimKeyRun?.(current.userId, current.responseId, current.processId);
      // The run had its whole answer; only the confirmation that it finished was never given.
      if (current.preparedTerminal) return terminal(await recover(current)) ? 'stopped' : 'pending';
      if (current.generationCreatedAt == null) return 'pending';
      // Also where the queue refused the delivery that would have gone on with it.
      const ending = ended(current, { error: RUN_LOST, lost: true });
      const guard = { unstopped: ending.status === 'failed' };
      // A resumed run keeps what it wrote before its pause.
      const saved = current.review
        ? await deps.storage.stageTerminal(
            owner,
            responseId,
            { execution: current, ...guard },
            {
              generationCreatedAt: current.generationCreatedAt,
              providerExecutionId:
                current.resume?.providerExecutionId ?? current.review.providerExecutionId,
              ...ending,
            },
          )
        : await deps.storage.publish(
            owner,
            responseId,
            current.revision,
            { status: ending.status, responseJSON: ending.responseJSON },
            guard,
          );
      // Refused: it changed, or its owner stopped it just now. The next try decides anew.
      if (!saved.ok || !terminal(await recover(saved.record))) return 'pending';
      cancelPaused(current);
      return 'stopped';
    }
    // Only a Stop records its intent. A refusal tried again must not read its own as the owner's.
    let record = refusal
      ? await deps.storage.read(owner, responseId)
      : await requestResponseCancellation(deps, owner, responseId, (deps.now ?? Date.now)());
    // A refusal is about the decision it was given for. By now another one may wait for its worker.
    const decided = refusal?.record ?? record;
    if (decided?.resume) await deps.releaseDecision?.(decided);
    const retired = await finishRetired(owner, responseId);
    if (retired) {
      if (retired === 'stopped') cancelPaused(record ?? refusal?.record);
      return retired;
    }
    if (!record) throw new Error('Response retirement identity unavailable');
    // The end was saved by a process that is gone since. Its job has to end before that can count.
    if (refusal?.lost && (terminal(record) || record.pendingTerminal))
      await deps.jobs.abortJob(responseId, {
        expectedCreatedAt: record.generationCreatedAt,
        awaitProviderDrain: true,
        retainTerminalPersistence: true,
      });
    if (terminal(record)) {
      await recover(record);
      cancelStopped(record);
      return 'stopped';
    }
    if (
      record.pendingTerminal ||
      (!refusal && record.preparedTerminal && record.cancellationRequestedAt == null)
    ) {
      const recovered = await recover(record);
      if (terminal(recovered)) {
        cancelStopped(recovered, record);
        return 'stopped';
      }
      return 'pending';
    }
    // A late worker enrolled this run, or a later one, after all: that run settles the response.
    if (refusal && refusal.record.generationCreatedAt !== record.generationCreatedAt)
      return 'stopped';
    if (record.generationCreatedAt == null) {
      const ending = outcome(record);
      const response = {
        ...buildPendingBackgroundResponse(record),
        ...ending,
        completed_at: Math.floor((deps.now ?? Date.now)() / 1000),
      };
      const ended = await deps.storage.publish(
        owner,
        responseId,
        record.revision,
        { status: ending.status, responseJSON: JSON.stringify(response) },
        { unstopped: ending.status === 'failed' },
      );
      // This CAS beats enrollment publication, which must succeed before provider startup.
      if (ended.ok) return 'stopped';
      record = await deps.storage.read(owner, responseId);
      if (!record) {
        const retired = await finishRetired(owner, responseId);
        if (retired) return retired;
        throw new Error('Response disappeared during retirement');
      }
      if (terminal(record)) {
        await recover(record);
        cancelStopped(record);
        return 'stopped';
      }
      // The next try decides anew from the response as it is now.
      if (refusal) throw new Error('Refused response changed while it was ended');
    }
    const job = await deps.jobs.getJob(responseId);
    if (!job && (await isLost(record))) return endLost(record);
    if (!job && isReviewExpired(record, (deps.now ?? Date.now)())) return endWithoutJob(record);
    if (!job) {
      // Only an authorized channel Stop may settle a restart orphan. A review, resume,
      // or completion receipt owns its checkpoint. Unpublished fragments retain their TTL.
      if (
        !confirmRestartOrphan ||
        (record.status !== 'in_progress' && record.status !== 'queued') ||
        !record.requestKey.startsWith('channel:') ||
        record.cancellationRequestedAt == null ||
        record.review ||
        record.resume ||
        record.pendingTerminal ||
        record.preparedTerminal ||
        !(await confirmRestartOrphan(record))
      )
        return 'pending';
      const response = {
        ...buildPendingBackgroundResponse(record),
        status: 'cancelled' as const,
        completed_at: Math.floor((deps.now ?? Date.now)() / 1000),
      };
      const cancelled = await deps.storage.cancelOrphan(record, JSON.stringify(response));
      return cancelled.ok ? 'stopped' : 'pending';
    }
    if (
      record.generationCreatedAt == null ||
      job.createdAt !== record.generationCreatedAt ||
      job.metadata.userId !== record.userId ||
      responseTenantId(job.metadata.tenantId) !== responseTenantId(record.tenantId) ||
      job.metadata.agent_id !== record.agentId ||
      job.metadata.endpoint !== 'responses' ||
      job.metadata.conversationId !== record.conversationId ||
      job.metadata.responseMessageId !== record.responseId
    )
      throw new Error('Response retirement generation changed');
    if (
      refusal &&
      (record.resume?.providerExecutionId !== refusal.record.resume?.providerExecutionId ||
        (record.resume &&
          !refusal.lost &&
          job.metadata.providerExecutionStartedId === record.resume.providerExecutionId))
    )
      return 'stopped';
    const epoch = record.generationCreatedAt;
    const agentId = record.agentId;
    const conversationId = record.conversationId;
    const providerExecutionId = job.metadata.providerExecutionId;
    const providerExecutionOwnerId = job.metadata.providerExecutionOwnerId;
    async function cleanupRetiredAttempt(): Promise<boolean> {
      const retired = await retiredAuthority(owner, responseId);
      if (!retired) return false;
      if (
        retired.identity.generationCreatedAt !== epoch ||
        retired.identity.agentId !== agentId ||
        retired.identity.conversationId !== conversationId ||
        retired.providerExecutionId !== providerExecutionId ||
        retired.providerExecutionOwnerId !== providerExecutionOwnerId
      )
        throw new Error('Response retirement journal changed');
      await retired.cleanup();
      return true;
    }
    async function stageCancellation(): Promise<void> {
      const stopped = await deps.jobs.getJob(responseId);
      const proof = stopped?.metadata;
      if (
        !stopped ||
        (stopped.status !== 'aborted' && !(refusal?.lost && stopped.status === 'running')) ||
        !proof ||
        proof.providerDrained !== true ||
        stopped.createdAt !== epoch ||
        proof.userId !== owner.userId ||
        responseTenantId(proof.tenantId) !== responseTenantId(owner.tenantId) ||
        proof.agent_id !== agentId ||
        proof.endpoint !== 'responses' ||
        proof.responseMessageId !== responseId ||
        proof.conversationId !== conversationId ||
        proof.providerExecutionId !== providerExecutionId ||
        proof.providerExecutionOwnerId !== providerExecutionOwnerId ||
        !proof.providerExecutionId
      )
        return;
      const current = await deps.storage.read(owner, responseId);
      if (!current) {
        // The outer abort owns drain and release. Never recursively abort from this callback.
        if (await cleanupRetiredAttempt()) return;
        throw new Error('Response retirement journal changed');
      }
      if (current.generationCreatedAt !== epoch)
        throw new Error('Response retirement journal changed');
      if (terminal(current) || current.pendingTerminal) return;
      if (current.preparedTerminal) {
        // A lost-provider claim has fenced the worker. Stage its answer before the
        // cleanup abort can be mistaken for a user Stop.
        const prepared = current.preparedTerminal;
        // A recorded Stop instead follows the ordinary cancellation path after drain.
        if (
          !refusal?.lost ||
          stopped.status !== 'running' ||
          current.cancellationRequestedAt != null
        )
          return;
        if (
          prepared.providerExecutionId !== providerExecutionId ||
          prepared.ownerId !== providerExecutionOwnerId
        )
          throw new Error('Response retirement attempt changed');
        const saved = await deps.storage.stageTerminal(
          owner,
          responseId,
          { execution: current },
          prepared,
          { receipt: prepared },
        );
        if (!saved.ok) throw new Error('Response retirement receipt conflicted');
        return;
      }
      if (!refusal && current.cancellationRequestedAt == null)
        throw new Error('Response cancellation intent is unavailable');
      if (current.review && (!proof.checkpointNamespace || !deps.cleanupCheckpoint)) return;
      const receipt = {
        generationCreatedAt: epoch,
        providerExecutionId: proof.providerExecutionId,
        ...(proof.providerExecutionOwnerId == null
          ? {}
          : { ownerId: proof.providerExecutionOwnerId }),
        ...ended(current),
        ...(current.review
          ? {
              checkpointNamespace: proof.checkpointNamespace,
              ...(current.review.checkpointConfigJSON == null
                ? {}
                : { checkpointConfigJSON: current.review.checkpointConfigJSON }),
            }
          : {}),
      };
      try {
        const staged = await deps.storage.stageTerminal(
          owner,
          responseId,
          { execution: current, unstopped: receipt.status === 'failed' },
          receipt,
        );
        if (!staged.ok) throw new Error('Response retirement receipt conflicted');
      } catch (error) {
        const saved = await deps.storage.read(owner, responseId);
        if (!saved && (await cleanupRetiredAttempt())) return;
        // The worker may have saved its own end of this run since the read above. That one counts.
        if (
          !saved ||
          saved.generationCreatedAt !== epoch ||
          (!terminal(saved) &&
            saved.preparedTerminal?.providerExecutionId !== receipt.providerExecutionId &&
            saved.pendingTerminal?.providerExecutionId !== receipt.providerExecutionId)
        )
          throw error;
      }
    }
    // The servers look for lost runs among the running jobs. With its end saved first, the response
    // is found again whenever this server dies too: by its job, or by the end that waits.
    if (refusal?.lost) await stageCancellation();
    /** A run that waits has no process that would tell the pages which follow it. */
    const tellPages = () => {
      if (!job.metadata.writesChat) return;
      void deps.jobs.endWatch(responseId, epoch, record.conversationId).catch((error) => {
        logger.warn(
          '[Responses API] Failed to tell an open chat that its run was stopped:',
          getSafeErrorMetadata(error),
        );
      });
    };
    const aborted = await deps.jobs.abortJob(responseId, {
      expectedCreatedAt: record.generationCreatedAt,
      // A Stop follows the run wherever it goes. A refusal only ends the attempt it looked at.
      ...(refusal && {
        expectedProviderExecutionId: providerExecutionId,
        ...((job.status === 'running' || job.status === 'requires_action') && {
          expectedActiveStatus: job.status,
        }),
      }),
      awaitProviderDrain: true,
      retainTerminalPersistence: true,
      beforePublish: stageCancellation,
    });
    if (refusal && aborted.failureReason === 'generation_replaced')
      throw new Error('Refused response changed while it was ended');
    // Closure can win while the outer abort drains. Reuse cleanup authority,
    // without attempting to publish into the now-closed canonical scope.
    const retiredAfterDrain = await finishRetired(owner, responseId, true);
    if (retiredAfterDrain) {
      if (retiredAfterDrain === 'stopped') {
        cancelPaused(record);
        tellPages();
      }
      return retiredAfterDrain;
    }
    // Runtime publication includes provider drain and trailing writes; a missing job alone is not proof.
    let settled = await deps.storage.read(owner, responseId);
    if (settled && terminal(settled)) {
      await recover(settled);
      cancelStopped(settled, record);
      tellPages();
      return 'stopped';
    }
    if (settled?.pendingTerminal || settled?.preparedTerminal) {
      const recovered = await recover(settled);
      if (terminal(recovered)) {
        cancelStopped(recovered, record);
        tellPages();
        return 'stopped';
      }
      return 'pending';
    }
    // A repeated Stop can recover a failed runtime receipt only from the exact retained,
    // aborted and drained provider. Completed jobs and absent jobs are not cancellation proof.
    await stageCancellation();
    settled = await deps.storage.read(owner, responseId);
    if (settled?.pendingTerminal || settled?.preparedTerminal) settled = await recover(settled);
    if (settled && terminal(settled)) {
      cancelStopped(settled, record);
      tellPages();
      return 'stopped';
    }
    return 'pending';
  };
}

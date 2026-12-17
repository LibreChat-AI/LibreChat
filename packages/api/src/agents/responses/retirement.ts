import type { ResponseOwner, ResponseStorage, StoredResponseRecord } from '@librechat/data-schemas';
import type { GenerationJobManagerClass } from '~/stream/GenerationJobManager';
import type { ResponseFileCipherFactory } from '../remote/fileCipher';
import type { ResponseCheckpointIdentity } from './checkpoint';
import type { ResponseCompletionRecord } from './completion';
import type { ResponseError } from './types';
import {
  createResponseCompletion,
  createResponseExecutionRelease,
  createResponseExecutionConfirmation,
} from './completion';
import { buildPendingBackgroundResponse } from './background';
import { responseTenantId } from './scope';

export interface ResponseRetirementDependencies {
  getFileCipher?: ResponseFileCipherFactory;
  storage: ResponseStorage;
  jobs: Pick<
    GenerationJobManagerClass,
    'getJob' | 'abortJob' | 'finishProviderTerminalPersistence'
  >;
  /** Required before a durably paused response may publish cancellation. Must be idempotent. */
  cleanupCheckpoint?: (
    record: ResponseCheckpointIdentity,
    checkpointNamespace: string,
  ) => Promise<void>;
  recoverTerminal?: (record: StoredResponseRecord) => Promise<ResponseCompletionRecord>;
  now?: () => number;
}

const terminal = (record: StoredResponseRecord) =>
  ['completed', 'failed', 'incomplete', 'cancelled'].includes(record.status);

/** Internal cleanup authority: may stop one owned response, never execute or disclose its output. */
export function createResponseRetirement(deps: ResponseRetirementDependencies): (
  owner: ResponseOwner,
  responseId: string,
  confirmRestartOrphan?: (record: StoredResponseRecord) => Promise<boolean>,
  /** Ends the response as failed for this reason. Without one it is cancelled. */
  refusal?: ResponseError,
) => Promise<'stopped' | 'pending'> {
  const recover =
    deps.recoverTerminal ??
    createResponseCompletion({
      getFileCipher: deps.getFileCipher,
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
    const status = refusal ? ('failed' as const) : ('cancelled' as const);
    const outcome = { status, ...(refusal ? { error: refusal } : {}) };
    // Only a Stop records its intent. A refusal tried again must not read its own as the owner's.
    let record = refusal
      ? await deps.storage.read(owner, responseId)
      : await deps.storage.requestCancellation(owner, responseId, (deps.now ?? Date.now)());
    const retired = await finishRetired(owner, responseId);
    if (retired) return retired;
    if (!record) throw new Error('Response retirement identity unavailable');
    if (terminal(record)) {
      await recover(record);
      return 'stopped';
    }
    if (record.pendingTerminal) {
      return terminal(await recover(record)) ? 'stopped' : 'pending';
    }
    if (record.generationCreatedAt == null) {
      const response = {
        ...buildPendingBackgroundResponse(record),
        ...outcome,
        completed_at: Math.floor((deps.now ?? Date.now)() / 1000),
      };
      const ended = await deps.storage.publish(owner, responseId, record.revision, {
        status,
        responseJSON: JSON.stringify(response),
      });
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
        return 'stopped';
      }
      if (refusal) {
        // A late worker enrolled after all: its run settles the response.
        if (record.generationCreatedAt != null) return 'stopped';
        throw new Error('Refused response changed while it was ended');
      }
    }
    const job = await deps.jobs.getJob(responseId);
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
        stopped?.status !== 'aborted' ||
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
      if (terminal(current) || current.pendingTerminal || current.preparedTerminal) return;
      if (!refusal && current.cancellationRequestedAt == null)
        throw new Error('Response cancellation intent is unavailable');
      if (current.review && (!proof.checkpointNamespace || !deps.cleanupCheckpoint)) return;
      const response = {
        ...buildPendingBackgroundResponse(current),
        model: current.agentId,
        ...outcome,
        completed_at: Math.floor((deps.now ?? Date.now)() / 1000),
      };
      const receipt = {
        generationCreatedAt: epoch,
        providerExecutionId: proof.providerExecutionId,
        ...(proof.providerExecutionOwnerId == null
          ? {}
          : { ownerId: proof.providerExecutionOwnerId }),
        status,
        responseJSON: JSON.stringify(response),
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
          { execution: current },
          receipt,
        );
        if (!staged.ok) throw new Error('Response retirement receipt conflicted');
      } catch (error) {
        const saved = await deps.storage.read(owner, responseId);
        if (!saved && (await cleanupRetiredAttempt())) return;
        if (
          !saved ||
          saved.generationCreatedAt !== epoch ||
          (!terminal(saved) &&
            (saved.pendingTerminal?.providerExecutionId !== receipt.providerExecutionId ||
              saved.pendingTerminal.responseJSON !== receipt.responseJSON))
        )
          throw error;
      }
    }
    await deps.jobs.abortJob(responseId, {
      expectedCreatedAt: record.generationCreatedAt,
      awaitProviderDrain: true,
      retainTerminalPersistence: true,
      beforePublish: stageCancellation,
    });
    // Closure can win while the outer abort drains. Reuse cleanup authority,
    // without attempting to publish into the now-closed canonical scope.
    const retiredAfterDrain = await finishRetired(owner, responseId, true);
    if (retiredAfterDrain) return retiredAfterDrain;
    // Runtime publication includes provider drain and trailing writes; a missing job alone is not proof.
    let settled = await deps.storage.read(owner, responseId);
    if (settled && terminal(settled)) {
      await recover(settled);
      return 'stopped';
    }
    if (settled?.pendingTerminal || settled?.preparedTerminal)
      return terminal(await recover(settled)) ? 'stopped' : 'pending';
    // A repeated Stop can recover a failed runtime receipt only from the exact retained,
    // aborted and drained provider. Completed jobs and absent jobs are not cancellation proof.
    await stageCancellation();
    settled = await deps.storage.read(owner, responseId);
    if (settled?.pendingTerminal || settled?.preparedTerminal) settled = await recover(settled);
    return settled && terminal(settled) ? 'stopped' : 'pending';
  };
}

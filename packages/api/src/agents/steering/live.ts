import { SYSTEM_TENANT_ID } from '@librechat/data-schemas';
import { isAgentsEndpoint, isEphemeralAgentId } from 'librechat-data-provider';

import type { IJobStore } from '~/stream/interfaces/IJobStore';

type Target = {
  conversationId: string;
  createdAt: number;
  userId: string;
  tenantId: string;
  agentId: string;
  /** Required by the consuming owner to reject a pause/resume of the same generation. */
  executionId?: string;
  executionOwnerId?: string;
};

type Result =
  | { ok: true; value: { executionId: string } }
  | {
      ok: false;
      code: 'INVALID_TARGET' | 'NO_ACTIVE_RUN' | 'UNAUTHORIZED' | 'RUN_REPLACED' | 'RUN_PAUSED';
    };

/** Snapshot only. A positive read is not owner approval, ACL evidence, a spend lease, or a claim. */
export async function readLiveSteerTarget(
  store: Pick<IJobStore, 'getJob'>,
  target: Target,
): Promise<Result> {
  if (
    !target.conversationId ||
    target.conversationId === 'new' ||
    !Number.isSafeInteger(target.createdAt) ||
    target.createdAt < 0 ||
    !target.userId ||
    !target.tenantId ||
    target.tenantId === SYSTEM_TENANT_ID ||
    target.tenantId === '_' ||
    isEphemeralAgentId(target.agentId) ||
    target.executionId === '' ||
    target.executionOwnerId === ''
  ) {
    return { ok: false, code: 'INVALID_TARGET' };
  }

  const job = await store.getJob(target.conversationId);
  if (job == null) {
    return { ok: false, code: 'NO_ACTIVE_RUN' };
  }
  if (job.userId !== target.userId || job.tenantId !== target.tenantId) {
    return { ok: false, code: 'UNAUTHORIZED' };
  }
  if (job.createdAt !== target.createdAt) {
    return { ok: false, code: 'RUN_REPLACED' };
  }
  if (job.status === 'requires_action' || job.pendingAction != null || job.pendingActionId != null) {
    return { ok: false, code: 'RUN_PAUSED' };
  }
  const executionId = job.providerExecutionId;
  if (
    job.status !== 'running' ||
    job.streamId !== target.conversationId ||
    job.conversationId !== target.conversationId ||
    job.agent_id !== target.agentId ||
    !isAgentsEndpoint(job.endpoint) ||
    job.subagentTaskId ||
    job.isTemporary === true ||
    job.generationProtocolVersion !== 2 ||
    !executionId ||
    job.providerExecutionStartedId !== executionId ||
    job.providerDrained !== false ||
    job.providerAbortReady !== true
  ) {
    return { ok: false, code: 'NO_ACTIVE_RUN' };
  }
  if (
    (target.executionId != null && executionId !== target.executionId) ||
    (target.executionOwnerId != null && job.providerExecutionOwnerId !== target.executionOwnerId)
  ) {
    return { ok: false, code: 'RUN_REPLACED' };
  }
  return { ok: true, value: { executionId } };
}

type Actor = { id?: string; tenantId?: string };
type Scope = Pick<Target, 'conversationId' | 'agentId' | 'createdAt'> & {
  executionId: string;
  executionOwnerId: string;
  provider: string;
  model: string;
  /** Digest of the exact normalized, text-only live-steer payload. */
  digest: string;
  maxSpendMicrousd: number;
};

type ApprovalResult =
  | { ok: true }
  | Extract<Result, { ok: false }>
  | { ok: false; code: 'APPROVAL_EXPIRED' | 'APPROVAL_USED' | 'APPROVAL_MISMATCH' };

type Revalidate = (actor: Actor, scope: Scope) => Promise<ApprovalResult>;

/**
 * Owner-local only. The caller supplies an authenticated owner and a scope resolved by the
 * live runtime, not IDs or routing asserted by a request body. No replica or restart may
 * recreate this approval. Consuming it is not permission to deliver or spend.
 */
export async function createLiveSteerApproval(
  actor: Actor,
  scope: Scope,
  expiresAt: number,
  deps: {
    store: Pick<IJobStore, 'getJob'>;
    checkAccess: (actor: Readonly<Actor>, scope: Readonly<Scope>) => Promise<boolean>;
    /** Check the owner-local execution and resolved route, not the job's display model. */
    matchesExecution: (scope: Readonly<Scope>) => boolean;
  },
): Promise<{ ok: true; consume: Revalidate } | Extract<ApprovalResult, { ok: false }>> {
  const { id: userId, tenantId } = actor;
  if (!userId || !tenantId) return { ok: false, code: 'UNAUTHORIZED' };
  if (
    !scope.executionId ||
    !scope.executionOwnerId ||
    !scope.provider ||
    !scope.model ||
    !/^[a-f0-9]{64}$/.test(scope.digest) ||
    !Number.isSafeInteger(scope.maxSpendMicrousd) ||
    scope.maxSpendMicrousd <= 0 ||
    !Number.isSafeInteger(expiresAt)
  ) {
    return { ok: false, code: 'INVALID_TARGET' };
  }

  const binding = Object.freeze({ ...scope });
  const owner = Object.freeze({ id: userId, tenantId });
  const target = { ...binding, userId, tenantId };
  const revalidate = async (): Promise<ApprovalResult> => {
    if (Date.now() >= expiresAt) return { ok: false, code: 'APPROVAL_EXPIRED' };
    if (!(await deps.checkAccess(owner, binding))) return { ok: false, code: 'UNAUTHORIZED' };
    return readLiveSteerTarget(deps.store, target);
  };
  const checkLocal = (): ApprovalResult => {
    if (Date.now() >= expiresAt) return { ok: false, code: 'APPROVAL_EXPIRED' };
    if (!deps.matchesExecution(binding)) return { ok: false, code: 'RUN_REPLACED' };
    return { ok: true };
  };
  const initial = await revalidate();
  if (!initial.ok) return initial;
  const local = checkLocal();
  if (!local.ok) return local;

  let used = false;
  return {
    ok: true,
    async consume(actor, scope) {
      if (used) return { ok: false, code: 'APPROVAL_USED' };
      if (actor.id !== userId || actor.tenantId !== tenantId) {
        return { ok: false, code: 'UNAUTHORIZED' };
      }
      if (
        scope.conversationId !== binding.conversationId ||
        scope.createdAt !== binding.createdAt ||
        scope.agentId !== binding.agentId ||
        scope.executionId !== binding.executionId ||
        scope.executionOwnerId !== binding.executionOwnerId ||
        scope.provider !== binding.provider ||
        scope.model !== binding.model ||
        scope.digest !== binding.digest ||
        scope.maxSpendMicrousd !== binding.maxSpendMicrousd
      ) {
        return { ok: false, code: 'APPROVAL_MISMATCH' };
      }
      const result = await revalidate();
      if (!result.ok) return result;
      const local = checkLocal();
      if (!local.ok) return local;
      // No await between the second check and the write: competing consumes share this closure.
      if (used) return { ok: false, code: 'APPROVAL_USED' };
      used = true;
      return { ok: true };
    },
  };
}

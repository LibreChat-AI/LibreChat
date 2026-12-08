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
  executionId: string;
  executionOwnerId: string;
};

type Result =
  | { ok: true }
  | {
      ok: false;
      code: 'INVALID_TARGET' | 'NO_ACTIVE_RUN' | 'UNAUTHORIZED' | 'RUN_REPLACED' | 'RUN_PAUSED';
    };

export function invalidLiveSteerTarget(target: Target): boolean {
  return (
    !target.conversationId ||
    target.conversationId === 'new' ||
    !Number.isSafeInteger(target.createdAt) ||
    target.createdAt < 0 ||
    !target.userId ||
    !target.tenantId ||
    target.tenantId === SYSTEM_TENANT_ID ||
    target.tenantId === '_' ||
    isEphemeralAgentId(target.agentId) ||
    !target.executionId ||
    !target.executionOwnerId
  );
}

/** Snapshot only. A positive read is not owner approval, ACL evidence, a spend lease, or a claim. */
export async function readLiveSteerTarget(
  store: Pick<IJobStore, 'getJob'>,
  target: Target,
): Promise<Result> {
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
  if (
    job.status === 'requires_action' ||
    job.pendingAction != null ||
    job.pendingActionId != null
  ) {
    return { ok: false, code: 'RUN_PAUSED' };
  }
  const executionId = job.providerExecutionId;
  const expiry = job.retentionExpiresAt == null ? undefined : Date.parse(job.retentionExpiresAt);
  if (
    job.status !== 'running' ||
    job.streamId !== target.conversationId ||
    job.conversationId !== target.conversationId ||
    job.agent_id !== target.agentId ||
    !isAgentsEndpoint(job.endpoint) ||
    job.subagentTaskId ||
    job.trigger != null ||
    job.scheduleId != null ||
    job.agentEventDeliveryKey != null ||
    job.agentEventBindingId != null ||
    job.isNewConversation === true ||
    job.isTemporary === true ||
    (expiry != null && (!Number.isFinite(expiry) || expiry <= Date.now())) ||
    job.compact === true ||
    job.steersClosed === true ||
    job.generationProtocolVersion !== 2 ||
    !executionId ||
    !job.providerExecutionOwnerId ||
    job.providerExecutionStartedId !== executionId ||
    job.providerDrained !== false ||
    job.providerAbortReady !== true
  ) {
    return { ok: false, code: 'NO_ACTIVE_RUN' };
  }
  if (
    executionId !== target.executionId ||
    job.providerExecutionOwnerId !== target.executionOwnerId
  ) {
    return { ok: false, code: 'RUN_REPLACED' };
  }
  return { ok: true };
}

type Actor = { id?: string; tenantId?: string };
type Execution = Omit<Target, 'userId' | 'tenantId'> & {
  provider: string;
  model: string;
};

type Scope = Execution & {
  /** Digest of the exact normalized, text-only live-steer payload. */
  digest: string;
  maxSpendMicrousd: number;
};

type ApprovalResult =
  | { ok: true }
  | Extract<Result, { ok: false }>
  | { ok: false; code: 'APPROVAL_EXPIRED' | 'APPROVAL_USED' | 'APPROVAL_MISMATCH' };

type Consume = (actor: Actor, scope: Scope) => Promise<ApprovalResult>;

type Access = { agentId: string; tenantId: string; allowed: boolean };

export type LiveSteerExecution = Execution & {
  userId: string;
  tenantId: string;
  signal: AbortSignal;
};

export function sameExecution(candidate: Execution, binding: Execution): boolean {
  return (
    candidate.conversationId === binding.conversationId &&
    candidate.createdAt === binding.createdAt &&
    candidate.agentId === binding.agentId &&
    candidate.executionId === binding.executionId &&
    candidate.executionOwnerId === binding.executionOwnerId &&
    candidate.provider === binding.provider &&
    candidate.model === binding.model
  );
}

/**
 * Owner-local only. The caller supplies an authenticated owner and a scope resolved by the
 * live runtime, not IDs or routing asserted by a request body. No replica or restart may
 * recreate this approval. Consuming it is not permission to deliver or spend.
 */
export async function createLiveSteerApproval(
  actor: Actor,
  scope: Scope,
  expiresAt: number,
  {
    store,
    readAccess,
    readExecution,
  }: {
    store: Pick<IJobStore, 'getJob'>;
    /** Load the saved agent in this tenant and evaluate the owner's current ACL; null if missing. */
    readAccess: (owner: Readonly<Required<Actor>>, agentId: string) => Promise<Access | null>;
    /** Read the active owner-local execution, including its actual route and cancellation signal. */
    readExecution: (conversationId: string) => Readonly<LiveSteerExecution> | undefined;
  },
): Promise<{ ok: true; consume: Consume } | Extract<ApprovalResult, { ok: false }>> {
  const { id: userId, tenantId } = actor;
  if (!userId || !tenantId) return { ok: false, code: 'UNAUTHORIZED' };
  if (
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
  if (invalidLiveSteerTarget(target)) return { ok: false, code: 'INVALID_TARGET' };
  const expired = () => Date.now() >= expiresAt;
  const revalidate = async (): Promise<ApprovalResult> => {
    if (expired()) return { ok: false, code: 'APPROVAL_EXPIRED' };
    const access = await readAccess(owner, binding.agentId);
    if (expired()) return { ok: false, code: 'APPROVAL_EXPIRED' };
    if (
      access?.allowed !== true ||
      access.agentId !== binding.agentId ||
      access.tenantId !== tenantId
    ) {
      return { ok: false, code: 'UNAUTHORIZED' };
    }
    // Take the durable snapshot after the ACL read, then check local state before commit.
    return readLiveSteerTarget(store, target);
  };
  const checkLocal = (): ApprovalResult => {
    if (expired()) return { ok: false, code: 'APPROVAL_EXPIRED' };
    const current = readExecution(binding.conversationId);
    if (
      current == null ||
      current.signal.aborted ||
      current.userId !== userId ||
      current.tenantId !== tenantId ||
      !sameExecution(current, binding)
    ) {
      return { ok: false, code: 'RUN_REPLACED' };
    }
    return expired() ? { ok: false, code: 'APPROVAL_EXPIRED' } : { ok: true };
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
        !sameExecution(scope, binding) ||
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

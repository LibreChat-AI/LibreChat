import { createHash, randomUUID } from 'node:crypto';
import type { SteerContinuation } from './spend';
import { createOwnedLiveSteerApproval } from './owner';
import { withBoundedSteer } from './bounded';

type Bounded = Parameters<typeof withBoundedSteer>;
type Actor = Parameters<typeof createOwnedLiveSteerApproval>[0];
type Failure = Extract<Awaited<ReturnType<typeof createOwnedLiveSteerApproval>>, { ok: false }>;
type Denied = Failure | { ok: false; code: 'APPROVAL_REQUIRED' | 'DECISION_NOT_OPEN' | 'DISABLED' };

const defaultDecisionMs = 30_000;

type Delivery = {
  /** Resolves after the initial leg settles. The next leg starts with fresh text context. */
  initial: () => Promise<string>;
  approve: (
    actor: Actor,
    text: string,
    maxSpendMicrousd: number,
    expiresAt: number,
  ) => Promise<Denied | { ok: true; approvalId: string }>;
  deliver: (
    actor: Actor,
    approvalId: string,
    text: string,
    signal?: AbortSignal,
  ) => Promise<Denied | { ok: true; answer: string }>;
};

function digest(text: string): string | undefined {
  if (
    typeof text !== 'string' ||
    text.length === 0 ||
    text.includes('\0') ||
    text.trim() !== text ||
    Buffer.from(text).toString() !== text
  ) {
    return undefined;
  }
  return createHash('sha256').update(text).digest('hex');
}

/** Private owner host contract. Approval IDs never resolve outside this invocation. */
export async function withLiveSteerDelivery<T>(
  req: Bounded[0],
  execution: Bounded[1],
  input: { text: string; limits?: Bounded[2]['limits']; decisionMs?: number },
  deps: Bounded[3] & { db: Parameters<typeof createOwnedLiveSteerApproval>[4] },
  invoke: (delivery: Delivery) => Promise<T>,
): Promise<Denied | { ok: true; value: T }> {
  if (input.limits == null) return { ok: false, code: 'DISABLED' };

  const duration = input.decisionMs ?? defaultDecisionMs;
  if (!Number.isSafeInteger(duration) || duration < 1 || duration > defaultDecisionMs) {
    return { ok: false, code: 'INVALID_TARGET' };
  }
  const owner = Object.freeze({ ...execution });
  const { conversationId, createdAt, agentId, executionId, executionOwnerId, provider, model } =
    owner;
  const isOwner = (actor: Actor) => actor.id === owner.userId && actor.tenantId === owner.tenantId;
  const value = await withBoundedSteer(
    req,
    owner,
    { text: input.text, limits: input.limits },
    { ...deps, teardownMs: duration },
    async (legs) => {
      let active = true;
      let deadline: number | undefined;
      let approving = false;
      let approval: (SteerContinuation & { id: string }) | undefined;
      let delivered = false;
      try {
        return await invoke({
          async initial() {
            const answer = await legs.initial();
            if (!active || owner.signal.aborted) throw new Error('NO_ACTIVE_RUN');
            deadline = Date.now() + duration;
            return answer;
          },
          async approve(actor, text, maxSpendMicrousd, expiresAt) {
            if (!active || owner.signal.aborted) return { ok: false, code: 'NO_ACTIVE_RUN' };
            if (!isOwner(actor)) return { ok: false, code: 'UNAUTHORIZED' };
            if (deadline == null) return { ok: false, code: 'DECISION_NOT_OPEN' };
            if (Date.now() >= deadline) return { ok: false, code: 'APPROVAL_EXPIRED' };
            if (!Number.isSafeInteger(expiresAt)) return { ok: false, code: 'INVALID_TARGET' };
            expiresAt = Math.min(expiresAt, deadline);
            if (approval != null || approving) return { ok: false, code: 'APPROVAL_USED' };
            const hash = digest(text);
            if (hash == null) return { ok: false, code: 'INVALID_TARGET' };
            const scope = {
              conversationId,
              createdAt,
              agentId,
              executionId,
              executionOwnerId,
              provider,
              model,
              digest: hash,
              maxSpendMicrousd,
            };
            approving = true;
            try {
              const result = await createOwnedLiveSteerApproval(
                actor,
                scope,
                expiresAt,
                deps.jobs,
                deps.db,
              );
              if (!result.ok) return result;
              if (!active || owner.signal.aborted) return { ok: false, code: 'NO_ACTIVE_RUN' };
              if (Date.now() >= expiresAt) return { ok: false, code: 'APPROVAL_EXPIRED' };
              const id = randomUUID();
              approval = { id, scope, expiresAt, consume: result.consume };
              return { ok: true, approvalId: id };
            } finally {
              approving = false;
            }
          },
          async deliver(actor, approvalId, text, signal) {
            if (!active || owner.signal.aborted) return { ok: false, code: 'NO_ACTIVE_RUN' };
            if (!isOwner(actor)) return { ok: false, code: 'UNAUTHORIZED' };
            if (approval == null || approval.id !== approvalId) {
              return { ok: false, code: 'APPROVAL_REQUIRED' };
            }
            if (delivered) return { ok: false, code: 'APPROVAL_USED' };
            if (Date.now() >= approval.expiresAt) return { ok: false, code: 'APPROVAL_EXPIRED' };
            if (digest(text) !== approval.scope.digest) {
              return { ok: false, code: 'APPROVAL_MISMATCH' };
            }
            // Claim only this attempt. The transport still consumes the approval and reserves spend.
            delivered = true;
            return { ok: true, answer: await legs.continue(text, { ...approval, signal }) };
          },
        });
      } finally {
        active = false;
      }
    },
  );
  return { ok: true, value };
}

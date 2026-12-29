import { z } from 'zod';
import { getTenantId, getUserId, SYSTEM_TENANT_ID } from '@librechat/data-schemas';
import type { ScheduleMethods } from '@librechat/data-schemas';
import type { OwnerText, Seal, TextBinding } from '~/protection/private/owner';
import type { IJobStoreV2 } from '~/stream/interfaces/IJobStore';
import type { TextKey } from '~/protection/private/crypto';
import type { ResolvedFixedResume } from './occurrence';
import { loadFixedResumeTarget, loadFixedStopTarget } from './occurrence';
import { createPrivateTextCipher } from '~/protection/private/crypto';

type Purpose = 'approval' | 'stream';
type Scope = { userId: string; tenantId?: string; conversationId: string };
type Expected = Parameters<typeof loadFixedResumeTarget>[1];
export type FixedPauseTarget = NonNullable<Awaited<ReturnType<typeof loadFixedResumeTarget>>>;

interface FixedPauseReferences {
  issue(purpose: Purpose, ref: ResolvedFixedResume, expected: Expected): Promise<string | null>;
  issuePair(
    ref: ResolvedFixedResume,
    expected: Expected,
    canAccess: (target: FixedPauseTarget) => Promise<boolean>,
  ): Promise<{
    approvalRef: string;
    streamRef: string;
    target: FixedPauseTarget;
    expiresAt: number;
  } | null>;
  resolve(
    purpose: Purpose,
    scope: Scope,
    reference: unknown,
  ): Promise<{ ref: ResolvedFixedResume; target: FixedPauseTarget } | null>;
}

const MAX_REFERENCE_LENGTH = 4096;
const claims = z.object({
  scheduleId: z.string().min(1),
  scheduledFor: z.number().int().positive(),
  deliveryKey: z.string().min(1),
  anchorMessageId: z.string().min(1),
  actionId: z.string().min(1),
  createdAt: z.number().int().positive(),
  checkpointNamespace: z.string().min(1),
  providerExecutionId: z.string().min(1),
  expiresAt: z.number().int().positive(),
});

function binding(purpose: Purpose | 'stop', scope: Scope): TextBinding | undefined {
  if (
    (purpose !== 'approval' && purpose !== 'stream' && purpose !== 'stop') ||
    !scope.userId ||
    !scope.conversationId ||
    scope.userId !== getUserId() ||
    scope.tenantId === SYSTEM_TENANT_ID ||
    scope.tenantId !== getTenantId()
  )
    return;
  const { userId, tenantId, conversationId } = scope;
  return (version) =>
    version === 'v1'
      ? [
          'fixed-schedule-pause-v1',
          purpose,
          userId,
          JSON.stringify(tenantId ?? null),
          conversationId,
        ]
      : ['fixed-schedule-pause', purpose, conversationId];
}

interface ReferenceDependencies {
  registry: Pick<ScheduleMethods, 'getFixedScheduleJob'>;
  store: Pick<IJobStoreV2, 'getJob'>;
}

/** The deployment credential key must be shared by replicas. Neither path grants a claim
 * or subscribes; the consumer must fence that operation with the returned pause identity. */
export function createFixedPauseReferences(
  deps: ReferenceDependencies & {
    /** Of the schedule's owner. */
    text: OwnerText;
  },
): FixedPauseReferences {
  const load = (ref: ResolvedFixedResume, expected: Expected) =>
    loadFixedResumeTarget(ref, expected, deps.registry, deps.store);
  function issueRef(
    seal: Seal,
    purpose: Purpose,
    ref: ResolvedFixedResume,
    target: FixedPauseTarget,
  ): string | null {
    const place = binding(purpose, ref);
    if (!place || target.expiresAt == null || target.expiresAt <= Date.now()) return null;
    const data = claims.safeParse({
      scheduleId: ref.scheduleId,
      scheduledFor: ref.scheduledFor.getTime(),
      deliveryKey: ref.deliveryKey,
      anchorMessageId: ref.anchorMessageId,
      actionId: target.pause.actionId,
      createdAt: target.pause.createdAt,
      checkpointNamespace: target.pause.checkpointNamespace,
      providerExecutionId: target.pause.providerExecutionId,
      expiresAt: target.expiresAt,
    });
    if (!data.success) return null;
    const reference = seal(JSON.stringify(data.data), place);
    return reference.length <= MAX_REFERENCE_LENGTH ? reference : null;
  }
  return {
    async issue(purpose, ref, expected) {
      if (!binding(purpose, ref)) return null;
      const target = await load(ref, expected);
      return target && issueRef(await deps.text.sealer(), purpose, ref, target);
    },
    async issuePair(ref, expected, canAccess) {
      if (!binding('approval', ref)) return null;
      const target = await load(ref, expected);
      if (!target || target.expiresAt == null || target.expiresAt <= Date.now()) return null;
      const sealing = deps.text.sealer();
      sealing.catch(() => {});
      if (!(await canAccess(target))) return null;
      const seal = await sealing;
      // Authorization can take several reads. Re-probe the exact pause before sealing both purposes.
      const fresh = await load(ref, expected);
      if (
        !fresh ||
        fresh.pause.providerExecutionId !== target.pause.providerExecutionId ||
        fresh.pause.checkpointNamespace !== target.pause.checkpointNamespace ||
        fresh.configRevision !== target.configRevision ||
        fresh.agentId !== target.agentId ||
        fresh.automatic !== target.automatic ||
        fresh.expiresAt == null ||
        fresh.expiresAt !== target.expiresAt
      )
        return null;
      const approvalRef = issueRef(seal, 'approval', ref, fresh);
      const streamRef = issueRef(seal, 'stream', ref, fresh);
      return approvalRef && streamRef
        ? { approvalRef, streamRef, target: fresh, expiresAt: fresh.expiresAt }
        : null;
    },
    async resolve(purpose, scope, reference) {
      const place = binding(purpose, scope);
      if (!place || typeof reference !== 'string' || reference.length > MAX_REFERENCE_LENGTH)
        return null;
      const text = await deps.text.unlock([reference]);
      let parsed: z.infer<typeof claims>;
      try {
        parsed = claims.parse(JSON.parse(text.open(reference, place)));
      } catch {
        return null;
      }
      const { scheduleId, scheduledFor, deliveryKey, anchorMessageId, actionId, createdAt } =
        parsed;
      if (parsed.expiresAt <= Date.now()) return null;
      const ref = {
        userId: scope.userId,
        tenantId: scope.tenantId,
        conversationId: scope.conversationId,
        scheduleId,
        scheduledFor: new Date(scheduledFor),
        deliveryKey,
        anchorMessageId,
      };
      const target = await load(ref, {
        userId: ref.userId,
        conversationId: ref.conversationId,
        actionId,
        createdAt,
      });
      if (
        !target ||
        target.expiresAt !== parsed.expiresAt ||
        parsed.expiresAt <= Date.now() ||
        target.pause.providerExecutionId !== parsed.providerExecutionId ||
        target.pause.checkpointNamespace !== parsed.checkpointNamespace
      )
        return null;
      return { ref, target };
    },
  };
}

const stopClaims = claims.extend({ actionId: claims.shape.actionId.optional() });
const STOP_REFERENCE_MS = 60_000;

type StopRef = ResolvedFixedResume & { createdAt: number };
export type FixedStopTarget = NonNullable<Awaited<ReturnType<typeof loadFixedStopTarget>>>;

/** Valid for a minute and read by the web process only, so the deployment's key seals it. */
export function createFixedStopReferences(deps: ReferenceDependencies & { key: TextKey }): {
  issue(
    ref: StopRef,
    canAccess: (target: FixedStopTarget) => Promise<boolean>,
  ): Promise<{
    stopRef: string;
    expiresAt: number;
    paused: boolean;
  } | null>;
  resolve(scope: Scope, reference: unknown): Promise<FixedStopTarget | null>;
} {
  const cipher = createPrivateTextCipher(deps.key);
  const load = (ref: StopRef) => loadFixedStopTarget(ref, deps.registry, deps.store);
  return {
    async issue(ref, canAccess) {
      const aad = binding('stop', ref)?.(cipher.version);
      if (!aad) return null;
      const target = await load(ref);
      if (!target || !(await canAccess(target))) return null;
      const now = Date.now();
      const expiresAt = Math.min(now + STOP_REFERENCE_MS, target.expiresAt ?? Infinity);
      if (expiresAt <= now) return null;
      const { actionId, providerExecutionId, checkpointNamespace } = target.identity;
      const data = stopClaims.safeParse({
        ...ref,
        scheduledFor: ref.scheduledFor.getTime(),
        actionId,
        providerExecutionId,
        checkpointNamespace,
        expiresAt,
      });
      if (!data.success) return null;
      const stopRef = cipher.seal(JSON.stringify(data.data), aad);
      return stopRef.length <= MAX_REFERENCE_LENGTH
        ? { stopRef, expiresAt, paused: actionId != null }
        : null;
    },
    async resolve(scope, reference) {
      const aad = binding('stop', scope)?.(cipher.version);
      if (!aad || typeof reference !== 'string' || reference.length > MAX_REFERENCE_LENGTH)
        return null;
      let parsed: z.infer<typeof stopClaims>;
      try {
        parsed = stopClaims.parse(JSON.parse(cipher.open(reference, aad)));
      } catch {
        return null;
      }
      if (parsed.expiresAt <= Date.now()) return null;
      const target = await load({
        ...scope,
        scheduleId: parsed.scheduleId,
        scheduledFor: new Date(parsed.scheduledFor),
        deliveryKey: parsed.deliveryKey,
        anchorMessageId: parsed.anchorMessageId,
        createdAt: parsed.createdAt,
      });
      if (
        !target ||
        parsed.expiresAt <= Date.now() ||
        target.identity.providerExecutionId !== parsed.providerExecutionId ||
        target.identity.checkpointNamespace !== parsed.checkpointNamespace ||
        target.identity.actionId !== parsed.actionId
      )
        return null;
      return target;
    },
  };
}

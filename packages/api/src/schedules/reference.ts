import { z } from 'zod';
import { getTenantId, getUserId, SYSTEM_TENANT_ID } from '@librechat/data-schemas';
import type { ScheduleMethods } from '@librechat/data-schemas';
import type { IJobStoreV2 } from '~/stream/interfaces/IJobStore';
import type { ResolvedFixedResume } from './occurrence';
import { createPrivateTextCipher } from '~/protection/private/crypto';
import { loadFixedResumeTarget } from './occurrence';

type Purpose = 'approval' | 'stream';
type Scope = { userId: string; tenantId?: string; conversationId: string };
type Expected = Parameters<typeof loadFixedResumeTarget>[1];
type Target = NonNullable<Awaited<ReturnType<typeof loadFixedResumeTarget>>>;

interface FixedPauseReferences {
  issue(purpose: Purpose, ref: ResolvedFixedResume, expected: Expected): Promise<string | null>;
  resolve(
    purpose: Purpose,
    scope: Scope,
    reference: unknown,
  ): Promise<{ ref: ResolvedFixedResume; target: Target } | null>;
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

function binding(purpose: Purpose, scope: Scope): string[] | undefined {
  if (
    (purpose !== 'approval' && purpose !== 'stream') ||
    !scope.userId ||
    !scope.conversationId ||
    scope.userId !== getUserId() ||
    scope.tenantId === SYSTEM_TENANT_ID ||
    scope.tenantId !== getTenantId()
  )
    return;
  return [
    'fixed-schedule-pause-v1',
    purpose,
    scope.userId,
    JSON.stringify(scope.tenantId ?? null),
    scope.conversationId,
  ];
}

/** The deployment credential key must be shared by replicas. Neither path grants a claim
 * or subscribes; the consumer must fence that operation with the returned pause identity. */
export function createFixedPauseReferences(deps: {
  key: string;
  registry: Pick<ScheduleMethods, 'getFixedScheduleJob'>;
  store: Pick<IJobStoreV2, 'getJob'>;
}): FixedPauseReferences {
  const cipher = createPrivateTextCipher(deps.key);
  const load = (ref: ResolvedFixedResume, expected: Expected) =>
    loadFixedResumeTarget(ref, expected, deps.registry, deps.store);
  return {
    async issue(purpose, ref, expected) {
      const aad = binding(purpose, ref);
      if (!aad) return null;
      const target = await load(ref, expected);
      if (!target || target.expiresAt == null || target.expiresAt <= Date.now()) return null;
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
      const reference = cipher.seal(JSON.stringify(data.data), aad);
      return reference.length <= MAX_REFERENCE_LENGTH ? reference : null;
    },
    async resolve(purpose, scope, reference) {
      const aad = binding(purpose, scope);
      if (!aad || typeof reference !== 'string' || reference.length > MAX_REFERENCE_LENGTH)
        return null;
      let parsed: z.infer<typeof claims>;
      try {
        parsed = claims.parse(JSON.parse(cipher.open(reference, aad)));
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

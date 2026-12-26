import type {
  AllMethods,
  AppConfig,
  FixedScheduleClaim,
  GenerationFenceStorage,
  LeaseDeps,
  MessageMethods,
  ScheduleMethods,
} from '@librechat/data-schemas';
import type { GenerationJobManagerClass } from './GenerationJobManager';
import type { StreamServices } from './createStreamServices';
import { createConversationClaims, conversationClaimsEnabled } from '~/schedules/claim';
import { createFixedDrainRecorder } from '~/schedules/occurrence';
import { createCompactionRetirement } from '~/agents/compaction';
import { createDecisionAuditor } from '~/agents/hitl/audit';
import { isEnabled } from '~/utils/common';

type Storage = LeaseDeps &
  Pick<MessageMethods, 'settleCompactionSnapshot'> &
  Pick<AllMethods, 'getUserById' | 'recordAuditEntry'> &
  Pick<ScheduleMethods, 'recordFixedScheduleDrain' | 'recordFixedSchedulePause'> & {
    fixedScheduleWrites: { claimFixedScheduleWrite: FixedScheduleClaim };
  };

/** Both API entry points use the same stores and fences for generation writes. */
export function createApiGenerationStorage(deps: {
  streams: StreamServices;
  fence: Pick<GenerationFenceStorage, 'advance'>;
  methods: Storage;
  config: () => Promise<AppConfig>;
  appConfig: Pick<AppConfig, 'config' | 'endpoints'>;
  keepCompleted?: string;
}): Parameters<GenerationJobManagerClass['configure']>[0] {
  const { streams, methods } = deps;
  return {
    ...streams,
    generationFence: deps.fence,
    providerLease: deps.appConfig.endpoints?.agents?.redisGenerationLease,
    conversationClaims: {
      enabled: () => deps.config().then(conversationClaimsEnabled),
      acquire: createConversationClaims({
        acquireResourceLock: methods.acquireResourceLock,
        renewResourceLock: methods.renewResourceLock,
        releaseResourceLock: methods.releaseResourceLock,
        ...methods.fixedScheduleWrites,
      }),
    },
    retireCompaction: createCompactionRetirement(methods),
    recordFixedDrain: createFixedDrainRecorder(methods.recordFixedScheduleDrain, {
      getJob: (id) => streams.jobStore.getJob(id),
      recordPause: methods.recordFixedSchedulePause,
    }),
    auditDecision: createDecisionAuditor({
      config: deps.config,
      getUserById: methods.getUserById,
      recordAuditEntry: methods.recordAuditEntry,
    }),
    cleanupOnComplete: !isEnabled(deps.keepCompleted),
    maxRuntimeReconcileAttempts: deps.appConfig.config.server?.streams?.maxRuntimeReconcileAttempts,
  };
}

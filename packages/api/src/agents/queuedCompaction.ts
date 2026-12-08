import { Run } from '@librechat/agents';
import { logger } from '@librechat/data-schemas';
import type { AppConfig } from '@librechat/data-schemas';
import type { Response } from 'express';
import type { IJobStoreV2 } from '~/stream/interfaces/IJobStore';
import type { SteerRunContext } from './steering/request';
import type { ServerRequest } from '~/types/http';
import { getSafeErrorMetadata } from '~/utils/errors';

type CompactionStore = Pick<IJobStoreV2, 'getJob' | 'updateQueuedCompaction'>;

type QueuedCompactionControl = {
  enable: () => Promise<boolean>;
  claim: (boundary: 'model' | 'terminal') => Promise<boolean>;
};

const sdkRun: typeof Run & { supportsQueuedCompaction?: boolean } = Run;

export function supportsQueuedCompaction(): boolean {
  return sdkRun.supportsQueuedCompaction === true;
}

export function resolveCompactionCapabilities(
  appConfig: Pick<AppConfig, 'summarization'> | undefined,
): { compactionEnabled: boolean; queuedCompactionEnabled: boolean } {
  const compactionEnabled = appConfig?.summarization?.enabled !== false;
  return {
    compactionEnabled,
    queuedCompactionEnabled: compactionEnabled && supportsQueuedCompaction(),
  };
}

export function createQueuedCompactionControl({
  streamId,
  createdAt,
  providerExecutionId,
  store,
}: {
  streamId: string | undefined;
  createdAt: number | undefined;
  providerExecutionId: string | undefined;
  store: CompactionStore;
}): QueuedCompactionControl | undefined {
  if (
    streamId == null ||
    createdAt == null ||
    !providerExecutionId ||
    !supportsQueuedCompaction()
  ) {
    return;
  }
  const updateCompaction = store.updateQueuedCompaction;
  if (updateCompaction == null) return;
  const update = (action: 'enable' | 'claim' | 'close') =>
    updateCompaction.call(store, streamId, createdAt, action, providerExecutionId);
  return {
    enable: () => update('enable'),
    claim: (boundary: 'model' | 'terminal') => update(boundary === 'terminal' ? 'close' : 'claim'),
  };
}

type Owner = { id?: string; tenantId?: string | null };
type Target = { conversationId?: unknown; generationCreatedAt?: unknown };
type FailureCode =
  | 'COMPACTION_DISABLED'
  | 'INVALID_COMPACTION_REQUEST'
  | 'NO_ACTIVE_RUN'
  | 'UNAUTHORIZED'
  | 'RUN_REPLACED'
  | 'FORBIDDEN'
  | 'COMPACTION_NOT_AVAILABLE';

export async function queueCompaction({
  user,
  target,
  enabled,
  store,
  checkAgentAccess,
}: {
  user: Owner;
  target: Target;
  enabled: boolean;
  store: CompactionStore;
  checkAgentAccess: (run: SteerRunContext) => Promise<boolean>;
}): Promise<{ status: 202 } | { status: 400 | 403 | 404 | 409; code: FailureCode }> {
  if (!enabled) return { status: 400, code: 'COMPACTION_DISABLED' };
  const { conversationId, generationCreatedAt } = target;
  if (
    typeof conversationId !== 'string' ||
    conversationId.length === 0 ||
    conversationId.length > 512 ||
    typeof generationCreatedAt !== 'number' ||
    !Number.isSafeInteger(generationCreatedAt) ||
    generationCreatedAt < 0
  ) {
    return { status: 400, code: 'INVALID_COMPACTION_REQUEST' };
  }
  const job = await store.getJob(conversationId);
  if (job == null) return { status: 404, code: 'NO_ACTIVE_RUN' };
  if (
    user.id == null ||
    job.userId !== user.id ||
    (job.tenantId ?? null) !== (user.tenantId ?? null)
  ) {
    return { status: 403, code: 'UNAUTHORIZED' };
  }
  if (job.createdAt !== generationCreatedAt) return { status: 409, code: 'RUN_REPLACED' };
  if (job.status !== 'running' && job.status !== 'requires_action') {
    return { status: 404, code: 'NO_ACTIVE_RUN' };
  }
  if (!(await checkAgentAccess({ agentId: job.agent_id, endpoint: job.endpoint }))) {
    return { status: 403, code: 'FORBIDDEN' };
  }
  const providerExecutionId = job.providerExecutionId;
  return providerExecutionId != null &&
    (await store.updateQueuedCompaction?.(
      conversationId,
      generationCreatedAt,
      'queue',
      providerExecutionId,
    )) === true
    ? { status: 202 }
    : { status: 409, code: 'COMPACTION_NOT_AVAILABLE' };
}

export async function handleQueuedCompactionRequest(
  req: ServerRequest,
  res: Response,
  store: CompactionStore,
  checkAgentAccess: (run: SteerRunContext) => Promise<boolean>,
): Promise<void> {
  try {
    const result = await queueCompaction({
      user: req.user ?? {},
      target: req.body ?? {},
      enabled: req.config?.summarization?.enabled !== false,
      store,
      checkAgentAccess,
    });
    res.status(result.status).json('code' in result ? { code: result.code } : { queued: true });
  } catch (error) {
    logger.error('[queuedCompaction] Could not queue compaction', getSafeErrorMetadata(error));
    res.status(500).json({ code: 'COMPACTION_QUEUE_FAILED' });
  }
}

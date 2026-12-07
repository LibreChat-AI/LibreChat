import { fixedOccurrenceToken } from '@librechat/data-schemas';
import type { ScheduleMethods } from '@librechat/data-schemas';
import type { Request, Response } from 'express';
import type { GenerationJobManagerClass } from '~/stream/GenerationJobManager';
import type { GenerationJob } from '~/types/stream';
import type { ServerRequest } from '~/types/http';
import { createFixedPauseReferences } from './reference';

export const FIXED_APPROVAL_HEADER = 'x-librechat-fixed-approval-token' as const;

type Target = NonNullable<
  Awaited<ReturnType<ReturnType<typeof createFixedPauseReferences>['resolve']>>
>['target'];
const targets = new WeakMap<Request, Target>();

export function readFixedApproval(req: Request): Target | undefined {
  return targets.get(req);
}

export function createFixedApprovalResolver(deps: {
  getKey: () => string | undefined;
  canAccess: (target: Target) => Promise<boolean>;
  registry: Pick<ScheduleMethods, 'getFixedScheduleJob'>;
  jobs: Pick<GenerationJobManagerClass, 'getJobStore' | 'getJob'>;
}): (req: Request, res: Response) => Promise<GenerationJob | null> {
  return async (req, res) => {
    const { conversationId, actionId, generationCreatedAt } = req.body ?? {};
    const user = (req as ServerRequest).user;
    const reference = req.headers[FIXED_APPROVAL_HEADER];
    const key = deps.getKey();
    if (
      typeof reference === 'string' &&
      key &&
      user?.id &&
      typeof conversationId === 'string' &&
      typeof actionId === 'string' &&
      Number.isSafeInteger(generationCreatedAt)
    ) {
      const references = createFixedPauseReferences({
        key,
        registry: deps.registry,
        store: deps.jobs.getJobStore(),
      });
      const resolved = await references.resolve(
        'approval',
        { userId: user.id, tenantId: user.tenantId, conversationId },
        reference,
      );
      if (
        resolved?.target.pause.actionId === actionId &&
        resolved.target.pause.createdAt === generationCreatedAt &&
        (await deps.canAccess(resolved.target))
      ) {
        const job = await deps.jobs.getJob(resolved.target.pause.streamId);
        if (matchesFixedApproval(job, resolved.target)) {
          targets.set(req, resolved.target);
          return job;
        }
      }
    }
    res.status(409).json({ code: 'FIXED_RESUME_TARGET_CHANGED' });
    return null;
  };
}

export function matchesFixedApprovalRequest(req: Request, target: Target): boolean {
  const { conversationId, actionId, generationCreatedAt } = req.body ?? {};
  const { pause } = target;
  const user = (req as ServerRequest).user;
  return (
    user?.id === pause.userId &&
    user.tenantId === pause.tenantId &&
    conversationId === pause.conversationId &&
    actionId === pause.actionId &&
    generationCreatedAt === pause.createdAt
  );
}

export function matchesFixedApproval(
  job: GenerationJob | null | undefined,
  target: Target,
): job is GenerationJob {
  const { pause, expiresAt } = target;
  return (
    job?.streamId === pause.streamId &&
    job.createdAt === pause.createdAt &&
    job.status === 'requires_action' &&
    job.metadata.userId === pause.userId &&
    job.metadata.tenantId === pause.tenantId &&
    job.metadata.conversationId === pause.conversationId &&
    job.metadata.endpoint === 'agents' &&
    Boolean(job.metadata.agent_id) &&
    job.metadata.scheduleId === pause.scheduleId &&
    job.metadata.scheduledFor === pause.scheduledFor.toISOString() &&
    job.metadata.fixedScheduleToken === fixedOccurrenceToken(pause) &&
    job.metadata.checkpointNamespace === pause.checkpointNamespace &&
    job.metadata.providerExecutionId === pause.providerExecutionId &&
    job.metadata.providerExecutionStartedId === pause.providerExecutionId &&
    job.metadata.providerDrained === true &&
    job.metadata.terminalPersistencePending === false &&
    job.metadata.pendingAction?.actionId === pause.actionId &&
    job.metadata.pendingAction.streamId === pause.streamId &&
    job.metadata.pendingAction.conversationId === pause.conversationId &&
    job.metadata.pendingAction.threadId === target.checkpoint.threadId &&
    job.metadata.pendingAction.expiresAt === expiresAt &&
    expiresAt != null &&
    expiresAt > Date.now()
  );
}

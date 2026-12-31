import type { TFixedSchedulePause } from 'librechat-data-provider';
import type { ScheduleMethods } from '@librechat/data-schemas';
import type { RequestHandler } from 'express';
import type { GenerationJobManagerClass } from '~/stream/GenerationJobManager';
import type { FixedPauseTarget, FixedStopTarget } from './reference';
import type { OwnerTextFactory } from '~/protection/private/owner';
import type { ScheduleExecutionMethods } from './contracts';
import type { ServerRequest } from '~/types/http';
import { createFixedPauseReferences } from './reference';

export function createFixedPauseAccess(deps: {
  isScheduleLive: ScheduleExecutionMethods['isScheduleLive'];
  getConvoOwnership: (
    userId: string,
    conversationId: string,
    tenantId: string | null,
  ) => Promise<{ subagentThread?: object } | null>;
}): (target: FixedPauseTarget | FixedStopTarget) => Promise<boolean> {
  return async (target) => {
    const { agentId, configRevision, automatic } = target;
    if ('identity' in target) {
      const { userId, tenantId, conversationId } = target.identity;
      const conversation = await deps.getConvoOwnership(userId, conversationId, tenantId ?? null);
      return conversation != null && conversation.subagentThread == null;
    }
    const { userId, tenantId, conversationId, scheduleId, scheduledFor } = target.pause;
    const [conversation, live] = await Promise.all([
      deps.getConvoOwnership(userId, conversationId, tenantId ?? null),
      deps.isScheduleLive(scheduleId, configRevision, {
        automatic,
        scheduledFor,
        fixed: { userId, tenantId, conversationId, agentId },
      }),
    ]);
    return live && conversation != null && conversation.subagentThread == null;
  };
}

export function createFixedPauseHandler(deps: {
  getOwnerText: OwnerTextFactory;
  registry: Pick<ScheduleMethods, 'findFixedSchedulePause' | 'getFixedScheduleJob'>;
  jobs: Pick<GenerationJobManagerClass, 'getJobStore'>;
  canAccess: (target: FixedPauseTarget) => Promise<boolean>;
}): RequestHandler {
  return async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const user = (req as ServerRequest).user;
    if (!user?.id) {
      res.sendStatus(401);
      return;
    }
    const text = deps.getOwnerText(user.id);
    const { runId } = req.params;
    try {
      if (text && typeof runId === 'string') {
        const ref = await deps.registry.findFixedSchedulePause(runId, {
          userId: user.id,
          tenantId: user.tenantId,
        });
        if (ref) {
          const refs = createFixedPauseReferences({
            text,
            registry: deps.registry,
            store: deps.jobs.getJobStore(),
          });
          const issued = await refs.issuePair(ref, ref, deps.canAccess);
          if (issued) {
            const { approvalRef, streamRef, target, expiresAt } = issued;
            const result: TFixedSchedulePause = {
              conversationId: target.pause.conversationId,
              scheduledFor: target.pause.scheduledFor.toISOString(),
              agentId: target.agentId,
              generationCreatedAt: target.pause.createdAt,
              actionId: target.pause.actionId,
              expiresAt,
              payload: target.action.payload,
              approvalRef,
              streamRef,
            };
            res.json(result);
            return;
          }
        }
      }
      res.status(404).json({ code: 'FIXED_PAUSE_NOT_FOUND' });
    } catch {
      res.status(503).json({ code: 'FIXED_PAUSE_UNAVAILABLE' });
    }
  };
}

import { z } from 'zod';
import { fixedOccurrenceToken } from '@librechat/data-schemas';
import type { ScheduleMethods } from '@librechat/data-schemas';
import type { RequestHandler } from 'express';
import type { StopGenerationDeps } from '~/agents/stop';
import type { FixedStopTarget } from './reference';
import type { ServerRequest } from '~/types/http';
import { FIXED_STOP_HEADER, isPrivateScheduleStream } from './private';
import { createFixedStopReferences } from './reference';
import { stopGeneration } from '~/agents/stop';

const body = z.object({ conversationId: z.string().min(1).max(512) }).strict();

export function createFixedStopHandlers(deps: {
  getKey: () => string | undefined;
  registry: Pick<ScheduleMethods, 'findFixedScheduleOccurrence' | 'getFixedScheduleJob'>;
  jobs: StopGenerationDeps['jobs'] & {
    waitForPrivateStopDrain: NonNullable<StopGenerationDeps['jobs']['waitForPrivateStopDrain']>;
    getJobStore: () => Parameters<typeof createFixedStopReferences>[0]['store'];
  };
  stop: Omit<StopGenerationDeps, 'jobs' | 'schedules'> & {
    schedules: StopGenerationDeps['schedules'] & Pick<ScheduleMethods, 'releaseFixedScheduleStop'>;
  };
  canAccess: (target: FixedStopTarget) => Promise<boolean>;
}): { issue: RequestHandler; stop: RequestHandler } {
  const handler =
    (issue: boolean): RequestHandler =>
    async (req, res) => {
      res.set('Cache-Control', 'no-store');
      const request = req as ServerRequest;
      const user = request.user;
      if (!user?.id) {
        res.sendStatus(401);
        return;
      }
      const notFound = () => res.status(404).json({ code: 'FIXED_STOP_NOT_FOUND' });
      const unavailable = () => res.status(503).json({ code: 'FIXED_STOP_UNAVAILABLE' });
      const key = deps.getKey();
      const { runId } = req.params;
      if (!key || typeof runId !== 'string') return void notFound();
      const scope = { userId: user.id, tenantId: user.tenantId };
      try {
        const input = issue ? undefined : body.safeParse(req.body);
        const reference = req.headers[FIXED_STOP_HEADER];
        if (
          !issue &&
          (!input?.success ||
            typeof reference !== 'string' ||
            isPrivateScheduleStream(input.data.conversationId))
        )
          return void notFound();
        const ref = await deps.registry.findFixedScheduleOccurrence(runId, scope, 'stop');
        if (!ref) return void notFound();
        const references = createFixedStopReferences({
          key,
          registry: deps.registry,
          store: deps.jobs.getJobStore(),
        });
        if (issue) {
          const result = await references.issue(ref, deps.canAccess);
          if (!result) return void notFound();
          res.json({ conversationId: ref.conversationId, ...result });
          return;
        }
        if (!input?.success || input.data.conversationId !== ref.conversationId)
          return void notFound();
        const target = await references.resolve(ref, reference);
        if (
          !target ||
          target.identity.scheduleId !== ref.scheduleId ||
          target.identity.scheduledFor.getTime() !== ref.scheduledFor.getTime() ||
          target.identity.createdAt !== ref.createdAt ||
          !(await deps.canAccess(target))
        )
          return void notFound();
        const { identity } = target;
        const job = await deps.jobs.getJob(identity.streamId);
        if (
          !job ||
          job.createdAt !== identity.createdAt ||
          job.status !== (identity.actionId ? 'requires_action' : 'running') ||
          job.metadata.providerExecutionId !== identity.providerExecutionId ||
          job.metadata.pendingAction?.actionId !== identity.actionId ||
          job.metadata.checkpointNamespace !== identity.checkpointNamespace ||
          job.metadata.userId !== user.id ||
          job.metadata.tenantId !== user.tenantId ||
          job.metadata.fixedScheduleToken !== fixedOccurrenceToken(identity)
        )
          return void notFound();
        const stopped = await stopGeneration(
          {
            streamId: identity.streamId,
            job,
            user,
            privateTarget: identity,
            agents: request.config?.endpoints?.agents,
            interfaceConfig: request.config?.interfaceConfig,
          },
          { ...deps.stop, jobs: deps.jobs },
        );
        if (!stopped.ok) return void notFound();
        if (stopped.value.persistenceFailed) return void unavailable();
        res.status(204).end();
      } catch {
        unavailable();
      }
    };
  return { issue: handler(true), stop: handler(false) };
}

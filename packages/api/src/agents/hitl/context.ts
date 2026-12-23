import type { RequestHandler } from 'express';
import type { GenerationJobManagerClass } from '~/stream/GenerationJobManager';
import type { createFixedApprovalResolver } from '~/schedules/resume';
import type { ServerRequest } from '~/types';
import { FIXED_APPROVAL_HEADER, readResumeJob } from '~/schedules/resume';
import { FIXED_STREAM_HEADER } from '~/schedules/stream';
import { FIXED_STOP_HEADER } from '~/schedules/private';
import { applyResumeRequest } from './policy';

/** Chat may restore chat checkpoints only; Responses owns its separate admission journal. */
export function createChatResumeContext(deps: {
  jobs: Pick<GenerationJobManagerClass, 'getJob'>;
  resolveFixed?: ReturnType<typeof createFixedApprovalResolver>;
  onError: (error: unknown) => void;
}): RequestHandler {
  return async (req, res, next) => {
    if (req.path.replace(/\/+$/, '').toLowerCase() !== '/resume') return next();
    if (
      req.headers[FIXED_STREAM_HEADER] !== undefined ||
      req.headers[FIXED_STOP_HEADER] !== undefined
    ) {
      res.status(409).json({ code: 'FIXED_RESUME_TARGET_CHANGED' });
      return;
    }
    const streamId = req.body?.conversationId;
    try {
      if (req.headers[FIXED_APPROVAL_HEADER] !== undefined) {
        if (!deps.resolveFixed) {
          res.status(409).json({ code: 'FIXED_RESUME_TARGET_CHANGED' });
          return;
        }
        const job = await deps.resolveFixed(req, res);
        if (!job) return;
        delete req.body.resumeCodeApprovalMode;
        applyResumeRequest(req, job.metadata.pendingAction?.resumeContext);
        return next();
      }
      if (typeof streamId !== 'string' || !streamId) return next();
      const resumeRequest = req as ServerRequest;
      resumeRequest.requestedResumeCodeApprovalMode = req.body.resumeCodeApprovalMode;
      delete req.body.resumeCodeApprovalMode;
      // Shared with the later steps of this request that need the same paused job.
      const job = await (readResumeJob(req, streamId, deps.jobs) ?? deps.jobs.getJob(streamId));
      if (job?.metadata.endpoint === 'responses') {
        res.status(404).json({ error: 'No paused generation for this conversation' });
        return;
      }
      /* Saved context belongs to the run's owner. For anyone else the body stays as sent,
       * and the later access and resume checks answer the request. */
      const { user } = resumeRequest;
      const tenant = job?.metadata.tenantId;
      const owned =
        job?.metadata.userId === user?.id && (tenant == null || tenant === user?.tenantId);
      applyResumeRequest(req, owned ? job?.metadata.pendingAction?.resumeContext : undefined);
    } catch (error) {
      deps.onError(error);
      res.status(503).json({ error: 'resume_context_unavailable' });
      return;
    }
    next();
  };
}

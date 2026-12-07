import type { ScheduleMethods } from '@librechat/data-schemas';
import type { Response } from 'express';
import type { IJobStoreV2 } from '~/stream/interfaces/IJobStore';
import type { ResolvedFixedResume } from './occurrence';
import { loadFixedResumeTarget } from './occurrence';

/** The internal controller entry is read-only until re-pause and terminal settlement are fenced. */
export async function respondToFixedResumeLoad(
  ref: ResolvedFixedResume,
  req: { user: { id: string; tenantId?: string }; body?: Record<string, unknown> },
  res: Response,
  registry: Pick<ScheduleMethods, 'getFixedScheduleJob'>,
  store: Pick<IJobStoreV2, 'getJob'>,
): Promise<void> {
  const { conversationId, actionId, generationCreatedAt } = req.body ?? {};
  const target =
    ref.tenantId === req.user.tenantId &&
    typeof conversationId === 'string' &&
    typeof actionId === 'string' &&
    typeof generationCreatedAt === 'number' &&
    Number.isSafeInteger(generationCreatedAt)
      ? await loadFixedResumeTarget(
          ref,
          { userId: req.user.id, conversationId, actionId, createdAt: generationCreatedAt },
          registry,
          store,
        )
      : null;
  if (!target) {
    res.status(409).json({ code: 'FIXED_RESUME_TARGET_CHANGED' });
    return;
  }
  res.status(503).json({ code: 'FIXED_RESUME_UNAVAILABLE' });
}

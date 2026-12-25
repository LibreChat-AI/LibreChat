import { logger } from '@librechat/data-schemas';
import type { ScheduleMethods } from '@librechat/data-schemas';
import type { Response } from 'express';
import type { GenerationJobManagerClass } from '~/stream/GenerationJobManager';
import type { ServerRequest } from '~/types/http';
import { getSafeErrorMetadata } from '~/utils/errors';

export interface ActiveJobsDeps {
  jobs: Pick<GenerationJobManagerClass, 'getActiveJobIdsForUser'>;
  getScheduledChats: ScheduleMethods['getScheduledChats'];
}

/**
 * The caller's running generations. A run that continues a chat has a private job and is not
 * among them, so a page that asks (`?scheduled=true`) is also told which chats schedules write
 * into, and when: that is how an open chat knows that its messages have moved.
 */
export function createActiveJobsHandler({ jobs, getScheduledChats }: ActiveJobsDeps) {
  return async function activeJobs(req: ServerRequest, res: Response): Promise<void> {
    const user = req.user;
    if (!user?.id) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    /** Left out when it cannot be read: the running generations are answered all the same, and
     *  a page keeps what it knew. */
    const readScheduled = () =>
      getScheduledChats(user.id).catch((error) => {
        logger.warn('[schedules] scheduled chats not read:', getSafeErrorMetadata(error));
        return undefined;
      });
    const [activeJobIds, scheduled] = await Promise.all([
      jobs.getActiveJobIdsForUser(user.id, user.tenantId),
      req.query.scheduled === 'true' ? readScheduled() : undefined,
    ]);
    res.json({ activeJobIds, ...(scheduled && { scheduled }) });
  };
}

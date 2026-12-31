import { logger } from '@librechat/data-schemas';
import type { ScheduleMethods, ConversationMethods } from '@librechat/data-schemas';
import type { Response } from 'express';
import type { GenerationJobManagerClass } from '~/stream/GenerationJobManager';
import type { SubagentThreadTaskStore } from '~/agents/subagentThreads';
import type { BackgroundTaskRegistryClass } from '~/agents/background';
import type { ServerRequest } from '~/types/http';
import { getSafeErrorMetadata } from '~/utils/errors';
import { isPrivateScheduleStream } from './private';

export interface ActiveJobsDeps {
  jobs: Pick<GenerationJobManagerClass, 'getActiveChatsForUser'>;
  getChildren: () => Pick<SubagentThreadTaskStore, 'unstreamedChats'>;
  background: Pick<BackgroundTaskRegistryClass, 'runningChats'>;
  getListedChatIds: ConversationMethods['getListedChatIds'];
  getScheduledChat: ScheduleMethods['getScheduledChat'];
}

/**
 * The caller's running generations, and in `answering` the chats that runs with a stream of their
 * own write into, such as those started through the API, each with the ids of its runs. A scheduled
 * run that continues a chat has a private job and is not among them, so a page that names its open
 * chat (`?scheduled=<conversationId>`) is also told when schedules write into it next and whether
 * one is doing so now: that is how the page knows that its messages have moved.
 */
export function createActiveJobsHandler({
  jobs,
  getScheduledChat,
  background,
  getChildren,
  getListedChatIds,
}: ActiveJobsDeps) {
  return async function activeJobs(req: ServerRequest, res: Response): Promise<void> {
    const user = req.user;
    if (!user?.id) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    const chat = req.query.scheduled;
    /** Left out when it cannot be read: the running generations are answered all the same, and
     *  a page keeps what it knew. */
    const readScheduled = (conversationId: string) =>
      getScheduledChat(user.id, conversationId).catch((error) => {
        logger.warn('[schedules] scheduled chat not read:', getSafeErrorMetadata(error));
        return undefined;
      });
    const [running, scheduled] = await Promise.all([
      jobs.getActiveChatsForUser(user.id, user.tenantId),
      typeof chat === 'string' && chat ? readScheduled(chat) : undefined,
    ]);
    const { activeJobIds, waitingJobIds = [], besideJobIds: helpers = [] } = running;
    const { answering, stoppableRunIds } = running;
    const candidates = new Set(helpers);
    for (const id of [
      ...getChildren().unstreamedChats(user.id, user.tenantId),
      ...background.runningChats(user.id, user.tenantId),
    ]) {
      if (id && !isPrivateScheduleStream(id)) candidates.add(id);
    }
    // A failed lookup must not expose unverified ids or hide the foreground answer.
    const besideJobIds =
      candidates.size === 0
        ? []
        : await getListedChatIds(user.id, [...candidates], user.tenantId).catch((error) => {
            logger.warn('[active] task chats not read:', getSafeErrorMetadata(error));
            return [];
          });
    res.json({
      activeJobIds,
      ...(besideJobIds.length && { besideJobIds }),
      ...(waitingJobIds.length > 0 && { waitingJobIds }),
      ...(Object.keys(answering).length > 0 && { answering }),
      ...(stoppableRunIds && { stoppableRunIds }),
      ...(scheduled && { scheduled }),
    });
  };
}

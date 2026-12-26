import { runAsSystem, tenantStorage } from '@librechat/data-schemas';
import type { MessageMethods } from '@librechat/data-schemas';
import type { SerializableJobData } from './interfaces/IJobStore';
import { APPROVAL_EXPIRED_ERROR } from './interfaces/IJobStore';

type ExpiredHandler = (streamId: string, job: SerializableJobData) => Promise<void>;

/** Saves the reason on the paused reply, so a reload says what the live stream said. */
async function saveExpiryReason(
  append: MessageMethods['appendPausedMessageError'],
  job: SerializableJobData,
): Promise<void> {
  const { userId, tenantId, conversationId, responseMessageId, completedAt } = job;
  if (!userId || !conversationId || !responseMessageId) {
    return;
  }
  const write = () =>
    append({
      user: userId,
      conversationId,
      messageId: responseMessageId,
      error: APPROVAL_EXPIRED_ERROR,
      endedAt: new Date(completedAt ?? Date.now()),
    });
  /** Expiry is found by a sweep as often as by a request, so no tenant is in scope here. */
  await (tenantId ? tenantStorage.run({ tenantId, userId }, write) : runAsSystem(write));
}

/**
 * What a server does once a pause has expired: saves the reason on the reply and runs the host's
 * own settlement. Both are attempted, and a failure of either leaves the job's host action
 * pending, so a later sweep on any server repeats them; each is safe to repeat.
 */
export function createApprovalExpiredHandler(
  methods: Pick<MessageMethods, 'appendPausedMessageError'>,
  settle: ExpiredHandler,
): ExpiredHandler {
  return async (streamId, job) => {
    const results = await Promise.allSettled([
      saveExpiryReason(methods.appendPausedMessageError, job),
      settle(streamId, job),
    ]);
    for (const result of results) {
      if (result.status === 'rejected') {
        throw result.reason;
      }
    }
  };
}

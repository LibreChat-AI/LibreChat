import { runAsSystem, tenantStorage } from '@librechat/data-schemas';
import type { MessageMethods } from '@librechat/data-schemas';
import type { ExpiryReasonWriter } from './GenerationJobManager';
import { APPROVAL_EXPIRED_ERROR } from './interfaces/IJobStore';

/** Saves the reason on the paused reply, so a reload says what the live stream said. */
export function createExpiryReasonWriter({
  appendPausedMessageError,
}: Pick<MessageMethods, 'appendPausedMessageError'>): ExpiryReasonWriter {
  return async ({ userId, tenantId, conversationId, responseMessageId, completedAt }) => {
    if (!userId || !conversationId || !responseMessageId) {
      return;
    }
    const write = () =>
      appendPausedMessageError({
        user: userId,
        conversationId,
        messageId: responseMessageId,
        error: APPROVAL_EXPIRED_ERROR,
        endedAt: new Date(completedAt ?? Date.now()),
      });
    /** Expiry is found by a sweep as often as by a request, so no tenant is in scope here. */
    await (tenantId ? tenantStorage.run({ tenantId, userId }, write) : runAsSystem(write));
  };
}

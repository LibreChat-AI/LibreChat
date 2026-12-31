import { tenantStorage } from '@librechat/data-schemas';
import type { StoredResponseRecord } from '@librechat/data-schemas';
import type { AgentTriggerDeliveryFailure } from '../triggers/engine';
import type { createResponseRetirement } from './retirement';
import type { ResponseError } from './types';
import { RESPONSE_WORKER_TOKEN_EXPIRED } from './worker';
import { START_EXPIRED } from '../triggers/wait';
import { responseTenantId } from './scope';

/** The error code of a response whose run nobody started before its time was over. */
export const NOT_STARTED_IN_TIME = 'not_started_in_time';

export interface ResponseRefusalDependencies {
  retire: ReturnType<typeof createResponseRetirement>;
  /** Frees the run slot that a queued response holds until a worker takes it. */
  release?: (userId: string, responseId: string) => Promise<void>;
  onError: (error: unknown) => void;
}

/** Why the response ended, in the owner's terms. Only a refusal's own code leaves the queue. */
export function refusalError({ status, code }: AgentTriggerDeliveryFailure): ResponseError {
  if (code === START_EXPIRED)
    return {
      type: 'server_error',
      code: NOT_STARTED_IN_TIME,
      message: 'The Agent did not start this request in time.',
    };
  // An expired worker token is the queue's own trouble, not a refusal.
  if (status == null || status < 400 || status >= 500 || code === RESPONSE_WORKER_TOKEN_EXPIRED)
    return {
      type: 'server_error',
      code: 'execution_failed',
      message: 'The Agent could not complete this request.',
    };
  let type: ResponseError['type'] = 'invalid_request';
  if (status === 404) type = 'not_found';
  if (status === 429) type = 'too_many_requests';
  const message = 'This request was refused before the Agent could start.';
  // The worker's own sign-in failed: its user, key or saved decision is no longer allowed.
  if (status === 401) return { type, code: 'response_authority_changed', message };
  return { type, code, message };
}

/**
 * Ends the stored response of a background request whose delivery the queue gives up. Nothing else
 * would: its owner would see it queued or in progress until it expires. A run that did start
 * settles its own response and is left alone.
 */
export function createResponseRefusal(
  deps: ResponseRefusalDependencies,
): (record: StoredResponseRecord, failure: AgentTriggerDeliveryFailure) => Promise<void> {
  return (record, failure) =>
    tenantStorage.run(
      { tenantId: responseTenantId(record.tenantId), userId: record.userId },
      async () => {
        const { userId, responseId } = record;
        const error = refusalError(failure);
        const outcome = await deps.retire(record, responseId, undefined, { record, error });
        await deps.release?.(userId, responseId);
        // Without its job a paused run cannot be ended before its deadline.
        if (outcome === 'pending') deps.onError(new Error('Refused response could not be ended'));
      },
    );
}

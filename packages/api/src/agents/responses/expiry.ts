import type { StoredResponseRecord } from '@librechat/data-schemas';
import type { ResponseError } from './types';

/** Why a response ends that waited for its owner until the deadline of the pause. */
export const REVIEW_EXPIRED: ResponseError = {
  type: 'invalid_request',
  code: 'review_expired',
  message: 'The time to answer or approve ran out before a decision was made.',
};

/** Past its deadline a pause can no longer be decided. A decision saved in time still counts. */
export function isReviewExpired(record: StoredResponseRecord, now: number): boolean {
  if (record.status !== 'requires_action' || !record.review || record.resume) return false;
  return record.review.expiresAt <= now;
}

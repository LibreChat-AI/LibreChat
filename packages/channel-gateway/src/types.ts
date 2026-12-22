import type { ResponseReviewView } from 'librechat-data-provider';
export type { ChannelServiceBundle as ChannelBundle } from 'librechat-data-provider';
export type {
  ChannelRunLease as Lease,
  ChannelRunLeaseRenewal as LeaseRenewal,
  ChannelResponseGrant as ResponseGrant,
  ChannelResponsePreparation as ResponsePreparation,
} from 'librechat-data-provider';
export interface Review {
  url: string;
  actionId: string;
  pendingAction?: ResponseReviewView['pendingAction'];
  pendingDecision?: ResponseReviewView['pendingDecision'];
}
export interface BackgroundResponse {
  id: string;
  object: 'response';
  model: string;
  background: true;
  store: true;
  status:
    | 'queued'
    | 'in_progress'
    | 'requires_action'
    | 'completed'
    | 'failed'
    | 'incomplete'
    | 'cancelled';
}
export interface Logger {
  /** `fields` carries only bounded identifiers and numbers, never request content. */
  info(event: string, fields?: Record<string, string | number>): void;
  /** `fields` carries only bounded identifiers and numbers, never request content. */
  warn(event: string, fields?: Record<string, string | number>): void;
  /** `fields` carries only bounded identifiers and numbers, never request content. */
  error(event: string, fields?: Record<string, string | number>): void;
}
export const logger: Logger = {
  info: (event, fields) => console.info(JSON.stringify({ level: 'info', event, ...fields })),
  warn: (event, fields) => console.warn(JSON.stringify({ level: 'warn', event, ...fields })),
  error: (event, fields) => console.error(JSON.stringify({ level: 'error', event, ...fields })),
};

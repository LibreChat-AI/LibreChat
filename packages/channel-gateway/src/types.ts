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
  /** The subagent whose tools ask. A server of an older release does not say. */
  askingAgent?: string;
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
  /** Printed only with `DEBUG_LOGGING=true`; takes the same bounded fields. */
  debug?(event: string, fields?: Record<string, string | number>): void;
  /** `fields` carries only bounded identifiers and numbers, never request content. */
  info(event: string, fields?: Record<string, string | number>): void;
  /** `fields` carries only bounded identifiers and numbers, never request content. */
  warn(event: string, fields?: Record<string, string | number>): void;
  /** `fields` carries only bounded identifiers and numbers, never request content. */
  error(event: string, fields?: Record<string, string | number>): void;
}
export const logger: Logger = {
  debug: (event, fields) => {
    if (process.env.DEBUG_LOGGING?.toLowerCase() !== 'true') return;
    console.debug(JSON.stringify({ level: 'debug', event, ...fields }));
  },
  info: (event, fields) => console.info(JSON.stringify({ level: 'info', event, ...fields })),
  warn: (event, fields) => console.warn(JSON.stringify({ level: 'warn', event, ...fields })),
  error: (event, fields) => console.error(JSON.stringify({ level: 'error', event, ...fields })),
};

import { AGENT_COMPLETION_SETTLE_MS_MAX } from 'librechat-data-provider';
import { AgentTriggerExecutionError } from './host';

export function completionSettleMs(configured: number | undefined): number {
  return Math.max(0, Math.min(configured ?? 0, AGENT_COMPLETION_SETTLE_MS_MAX));
}

export function settlingCompletion(until: Date): AgentTriggerExecutionError {
  return new AgentTriggerExecutionError('The completion settle window is open.', {
    mode: 'continue',
    certainty: 'definite',
    code: 'COMPLETION_SETTLING',
    retryable: true,
    deferWithoutAttempt: true,
    deferUntil: until,
  });
}

/** The queue persists the first deadline after ordering and readiness checks. */
export function completionSettleDeadline(now: number, duration: number, stored?: Date): number {
  return Math.min(now + duration, stored?.getTime() ?? Infinity);
}

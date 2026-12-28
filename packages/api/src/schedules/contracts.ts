import type { FixedScheduleResume, ScheduleMethods } from '@librechat/data-schemas';

/**
 * Recordable terminal/paused run outcome, as accepted by `recordRunOutcome`. A run that reports
 * its own outcome has started, so it was not missed.
 */
export type ScheduleRunOutcomeStatus = Exclude<
  Parameters<ScheduleMethods['recordRunOutcome']>[0]['status'],
  'missed'
>;

export interface RecordScheduleOutcomeInput {
  scheduleId?: string;
  scheduledFor?: string | Date;
  /** Exact generation whose terminal evidence is being persisted. */
  streamId?: string;
  jobCreatedAt?: number;
  /** Required for terminal settlement of a private occurrence. */
  providerExecutionId?: string;
  status: ScheduleRunOutcomeStatus;
  conversationId?: string;
  checkpointNamespace?: string;
  /** Erase the row's reserved conversationId (pre-start abort: no conversation exists). */
  clearConversationId?: boolean;
  error?: string;
  /** Settle only while the row is still `started`, never overwriting a paused or ended run. */
  onlyStarted?: boolean;
}

export type ScheduleResumeClaimResult =
  | { capacitySlot: number; claimToken: string; leaseBy: string }
  | { conflict: 'capacity' | 'overlap' | 'not-paused' | 'inactive' };

export interface ScheduleLiveOptions {
  automatic?: boolean;
  policy?: boolean;
  scheduledFor?: string | Date;
  fixed?: {
    userId: string;
    tenantId?: string;
    conversationId: string;
    agentId: string;
    dispatch?: true;
  };
}

export interface ScheduleResumeOptions {
  expectedConfigRevision?: number;
  automatic?: boolean;
  fixed?: FixedScheduleResume;
}

export interface ScheduleExecutionMethods {
  recordScheduleOutcome: (input: RecordScheduleOutcomeInput) => Promise<boolean>;
  /**
   * Whether a schedule is still live (exists and not soft-deleted). The loopback
   * chat controller calls this right after creating the generation job to re-fence
   * a fire against a delete/quiesce that landed in the claim -> POST window (when
   * the reservation row exists but the job did not yet, so the deletion's abort
   * missed it) — aborting before any messages are persisted.
   */

  isScheduleLive: (
    scheduleId: string,
    expectedConfigRevision?: number,
    options?: ScheduleLiveOptions,
  ) => Promise<boolean>;
}

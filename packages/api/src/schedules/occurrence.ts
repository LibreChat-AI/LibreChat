import {
  fixedOccurrenceToken,
  getTenantId,
  withFixedScheduleWriter,
} from '@librechat/data-schemas';
import type { ScheduleMethods, IScheduleRun } from '@librechat/data-schemas';
import type { SerializableJobData } from '~/stream/interfaces/IJobStore';
import type { GenerationJobMetadata } from '~/types/stream';
import { readScheduleFireContext } from './trigger';

export async function admitFixedOccurrence(
  req: Parameters<typeof readScheduleFireContext>[0],
  input: {
    userId: string;
    conversationId: string;
    deliveryKey?: string;
    isNewConversation: boolean;
  },
  admit: ScheduleMethods['admitFixedScheduleRun'],
): Promise<string | undefined> {
  if (input.isNewConversation) return;
  const fire = readScheduleFireContext(req);
  if (!fire) return;
  if (!input.deliveryKey) throw new Error('Fixed schedule delivery identity is unavailable');
  const ref = {
    scheduleId: fire.scheduleId,
    scheduledFor: new Date(fire.scheduledFor),
    userId: input.userId,
    tenantId: getTenantId(),
    conversationId: input.conversationId,
    deliveryKey: input.deliveryKey,
  };
  if (!(await admit(ref))) throw new Error('Fixed schedule occurrence is unavailable');
  return fixedOccurrenceToken(ref);
}

/** A job-store miss is not proof: an admitted creator may still be about to create its job. */
export async function cancelUnstartedFixedOccurrence(
  run: Pick<
    IScheduleRun,
    'scheduleId' | 'scheduledFor' | 'user' | 'tenantId' | 'fixedScheduleTarget' | 'deliveryKey'
  >,
  cancel: ScheduleMethods['cancelFixedScheduleRun'],
): Promise<boolean> {
  if (!run.scheduleId || !run.fixedScheduleTarget || !run.deliveryKey) return false;
  return cancel({
    scheduleId: run.scheduleId,
    scheduledFor: run.scheduledFor,
    userId: String(run.user),
    tenantId: run.tenantId,
    conversationId: run.fixedScheduleTarget,
    deliveryKey: run.deliveryKey,
  });
}

/** A denied or ambiguous fixed admission cannot settle a different creator's run. */
export function canSettleScheduleInitialization(
  finalized: boolean,
  recorded: boolean,
  scheduled: boolean,
  isNewConversation: boolean,
  jobCreatedAt?: number,
): boolean {
  return finalized && !recorded && (!scheduled || isNewConversation || jobCreatedAt != null);
}

export function fixedOccurrenceDrained(
  job: SerializableJobData | null,
  ref: Parameters<typeof fixedOccurrenceToken>[0],
): boolean {
  return (
    job != null &&
    job.fixedScheduleToken === fixedOccurrenceToken(ref) &&
    job.scheduleId === ref.scheduleId &&
    job.scheduledFor != null &&
    new Date(job.scheduledFor).getTime() === new Date(ref.scheduledFor).getTime() &&
    job.userId === ref.userId &&
    job.tenantId === ref.tenantId &&
    job.conversationId === ref.conversationId &&
    job.providerDrained === true &&
    job.terminalPersistencePending !== true &&
    job.terminalHostActionPending !== true &&
    (job.status === 'aborted' || job.status === 'error' || job.status === 'complete')
  );
}

export function persistFixedOccurrence<T>(
  job:
    | Pick<
        GenerationJobMetadata,
        | 'fixedScheduleToken'
        | 'scheduleId'
        | 'scheduledFor'
        | 'tenantId'
        | 'userId'
        | 'conversationId'
      >
    | undefined,
  userId: string,
  conversationId: string,
  save: () => Promise<T>,
): Promise<T> {
  if (job?.fixedScheduleToken == null) return save();
  const token = job.fixedScheduleToken;
  if (
    !job.scheduleId ||
    !job.scheduledFor ||
    job.userId !== userId ||
    job.tenantId !== getTenantId() ||
    job.conversationId !== conversationId ||
    token !==
      fixedOccurrenceToken({
        scheduleId: job.scheduleId,
        scheduledFor: job.scheduledFor,
        userId,
        tenantId: job.tenantId,
        conversationId,
      })
  )
    throw new Error('Fixed schedule writer identity changed');
  return withFixedScheduleWriter(
    { user: userId, conversationId, tenantId: job.tenantId, token },
    save,
  );
}

/** A disconnect writer can outlive the callback that queued it. Close before advertising provider drain. */
export function drainFixedOccurrenceSnapshots(
  job: Pick<GenerationJobMetadata, 'fixedScheduleToken'> | undefined,
  snapshots?: { close: () => Promise<void> },
): Promise<void> | undefined {
  if (job?.fixedScheduleToken) return snapshots?.close();
}

import { logger, redactKeys } from '@librechat/data-schemas';
import { ErrorTypes, ViolationTypes } from 'librechat-data-provider';
import type { RunRefusedReason } from 'librechat-data-provider';
import type { SubjectAdapter, SubjectInput, Settle } from './subject';
import type { SavedRun } from './context';
import { createTriggerExecutionContext, restoreExecutionContext } from './context';
import { getSafeErrorMetadata } from '~/utils/errors';
import { isTriggered } from '~/agents/chat/origin';

type TriggerRequest = Parameters<typeof createTriggerExecutionContext>[0];

/** A turn's outcome as the chat route has it, without the context the settler reads itself. */
export type TurnOutcome = Omit<Settle, 'executionContext'>;

/** What is kept of a run that found its agent gone. */
export const AGENT_GONE: RunRefusedReason = 'no_access';

/** How a triggered run's turn that threw ended, for its subject to record. */
export type TurnFailure = Pick<Settle, 'status' | 'error'>;

/**
 * How a triggered run's turn that threw ended. `aborted` must be read before the turn's job is
 * finalized: finalizing a job aborts its controller whatever the job ended as, so a signal read
 * afterwards reports every failure as a stop. A turn stopped, or whose schedule ended, was
 * interrupted. One refused for its owner's balance was skipped for it, which a key's event run
 * reports as `failed` with `insufficient_quota`. One whose agent is gone keeps that reason, as a
 * run that the route's own check refuses does. Anything else is an error.
 */
export function classifyTurnFailure(error: unknown, aborted = false): TurnFailure {
  const fields: { message?: unknown; code?: unknown } =
    error != null && typeof error === 'object' ? error : {};
  /** The outcome is kept on a run record, which a key in a provider's text must not reach. */
  const message = typeof fields.message === 'string' ? redactKeys(fields.message) : undefined;
  const { code } = fields;
  if (aborted || code === 'SCHEDULE_NO_LONGER_ACTIVE') {
    return { status: 'interrupted', error: message };
  }
  if (message?.includes(ViolationTypes.TOKEN_BALANCE)) {
    return { status: 'skipped_balance' };
  }
  if (code === ErrorTypes.AGENT_NOT_FOUND) return { status: 'error', error: AGENT_GONE };
  return { status: 'error', error: message || 'Generation failed' };
}

/**
 * Hands how a turn of a triggered run ended to the subject the run acts for, so each kind of
 * subject records its own runs. `true` when no subject records this run, or the one that
 * does recorded it; `false` when it could not.
 *
 * A schedule's runs are settled by the chat route itself, as they always were; this is for
 * every other subject that keeps a record of its runs.
 */
export function createRunSettler(
  adapters: ReadonlyArray<Pick<SubjectAdapter, 'claims' | 'settle'>>,
): (req: TriggerRequest, outcome: TurnOutcome) => Promise<boolean> {
  return async (req, outcome) => {
    if (!isTriggered(req)) return true;
    // The run started, so its trigger was read once already and reads the same now.
    const executionContext = createTriggerExecutionContext(req);
    if (!executionContext) return true;
    const input: SubjectInput = { req, executionContext };
    const adapter = adapters.find((candidate) => candidate.settle && candidate.claims(input));
    if (!adapter?.settle) return true;
    // Never thrown into the caller: the chat route settles on its way out, and its cleanup
    // after (releasing the generation, the owner's concurrency) must run. A run left active
    // is finished by its subject's sweep.
    try {
      return await adapter.settle({ ...outcome, executionContext, request: req });
    } catch (error) {
      logger.error('[agents] a triggered run could not be settled', getSafeErrorMetadata(error));
      return false;
    }
  };
}

/** A turn that lost its terminal claim before its answer was saved, as the chat route has it. */
export interface LostTurn {
  /** Whether the turn's abort signal fired. A Stop fires it, and so does a replacement. */
  aborted: boolean;
  /** Reads the conversation's generation job as the job store holds it now. */
  current: () => Promise<{ createdAt: number; status: string } | null | undefined>;
  conversationId?: string;
  jobCreatedAt?: number;
}

/**
 * Settles a triggered run whose Stop won the terminal claim before the turn saved its answer.
 * Stop settles a schedule's run itself, but every other subject's run is settled only by the
 * request that runs it, so the chat route hands it here on that path: without this, the run
 * stays active until its subject's sweep, and an item waiting on an answer is never told it
 * stopped.
 *
 * An aborted signal alone is no proof of a Stop: a generation that replaced this one aborts it
 * too. Only this generation's own job, ended as `aborted`, is; a replaced generation finds a
 * newer job, or none, and is left to the one that replaced it. Never throws.
 */
export async function settleStoppedTurn(
  settle: (req: TriggerRequest, outcome: TurnOutcome) => Promise<boolean>,
  req: TriggerRequest,
  turn: LostTurn,
): Promise<boolean> {
  if (!turn.aborted || turn.jobCreatedAt == null) return true;
  let job: Awaited<ReturnType<LostTurn['current']>>;
  try {
    job = await turn.current();
  } catch (error) {
    logger.warn('[agents] a stopped run could not be read back', getSafeErrorMetadata(error));
    return false;
  }
  if (job?.createdAt !== turn.jobCreatedAt || job.status !== 'aborted') return true;
  return settle(req, {
    status: 'interrupted',
    error: 'Scheduled run was stopped',
    jobCreatedAt: turn.jobCreatedAt,
    ...(turn.conversationId != null && { conversationId: turn.conversationId }),
  });
}

/** The saved job a resume continues, as far as settling its run reads it. */
export interface ResumedJob {
  createdAt: number;
  metadata?: SavedRun;
}

/**
 * How a resumed turn ended, as the resume host has it. With a status, the turn completed and
 * says how; with none, the turn is over and the run is recorded as its generation was left.
 */
export type ResumedOutcome = Omit<
  Settle,
  'executionContext' | 'request' | 'jobCreatedAt' | 'status'
> &
  Partial<Pick<Settle, 'status'>>;

/**
 * Tells the subject a paused triggered run acts for that the owner's answer resumed it, once
 * the resume is accepted and before its turn runs. Never throws.
 */
export function createResumeMarker(
  adapters: ReadonlyArray<Pick<SubjectAdapter, 'claims' | 'resumed'>>,
): (
  req: Parameters<typeof restoreExecutionContext>[0] & SubjectInput['req'],
  job: ResumedJob,
  conversationId?: string,
) => Promise<void> {
  return async (req, job, conversationId) => {
    try {
      const executionContext = restoreExecutionContext(req, job.metadata);
      if (!executionContext) return;
      const input: SubjectInput = { req, executionContext };
      const adapter = adapters.find((candidate) => candidate.resumed && candidate.claims(input));
      await adapter?.resumed?.({
        executionContext,
        request: req,
        jobCreatedAt: job.createdAt,
        ...(conversationId != null && { conversationId }),
      });
    } catch (failure) {
      logger.error('[agents] a resumed run could not be marked', getSafeErrorMetadata(failure));
    }
  };
}

/**
 * Hands how a resumed turn of a triggered run ended to the subject the run acts for. The run
 * is found again from the saved job the resume continues: the trigger the job kept names its
 * subject and delivery, and the job's own creation time names its generation, so any replica
 * settles the run the first request put on record. `true` when no subject records this run,
 * or the one that does recorded it; `false` when it could not.
 *
 * A schedule's resumed runs are settled by the resume route itself, as they always were.
 */
export function createResumeSettler(
  adapters: ReadonlyArray<Pick<SubjectAdapter, 'claims' | 'settle' | 'close'>>,
): (
  req: Parameters<typeof restoreExecutionContext>[0] & SubjectInput['req'],
  job: ResumedJob,
  outcome: ResumedOutcome,
) => Promise<boolean> {
  return async (req, job, { status, error, ...rest }) => {
    // Never thrown into the caller, as for a first turn: the resume route settles on its way
    // out. A run left active is finished by its subject's sweep.
    try {
      const executionContext = restoreExecutionContext(req, job.metadata);
      if (!executionContext) return true;
      const input: SubjectInput = { req, executionContext };
      const adapter = adapters.find((candidate) => candidate.settle && candidate.claims(input));
      if (!adapter?.settle) return true;
      const run = { ...rest, executionContext, request: req, jobCreatedAt: job.createdAt };
      if (status != null) return await adapter.settle({ ...run, status, error });
      return (await adapter.close?.(run)) ?? true;
    } catch (failure) {
      logger.error('[agents] a resumed run could not be settled', getSafeErrorMetadata(failure));
      return false;
    }
  };
}

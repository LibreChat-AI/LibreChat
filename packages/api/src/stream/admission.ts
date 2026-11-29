import { logger } from '@librechat/data-schemas';
import type { GenerationPredecessorState, JobStatus } from './interfaces/IJobStore';
import { JobPredecessorMismatchError } from './interfaces/IJobStore';
import { getSafeErrorText } from '../utils/errors';

const PREDECESSOR_MISMATCH_CODE: JobPredecessorMismatchError['code'] =
  'GENERATION_PREDECESSOR_MISMATCH';

export interface GenerationStartFailureContext {
  streamId: string;
  conversationId: string;
  /** Automatic continuation (trigger delivery, wake-up, queued turn); an active
   * winner answers it with a deferrable `PARENT_NOT_READY`. */
  continuation: boolean;
  expectedPredecessorCreatedAt?: number;
}

type PredecessorMismatchState = Partial<GenerationPredecessorState>;

function isJobStatus(value: unknown): value is JobStatus {
  return (
    value === 'running' ||
    value === 'requires_action' ||
    value === 'complete' ||
    value === 'error' ||
    value === 'aborted'
  );
}

/** Matches by `code` as well as class, mirroring how the controller selects its
 * 409 response, so the log level and the response never disagree. */
function getPredecessorMismatchState(error: unknown): PredecessorMismatchState | undefined {
  if (error instanceof JobPredecessorMismatchError) {
    return error.currentJob;
  }
  if (error == null || typeof error !== 'object' || !('code' in error)) {
    return undefined;
  }
  if (error.code !== PREDECESSOR_MISMATCH_CODE) {
    return undefined;
  }
  const currentJob = 'currentJob' in error ? error.currentJob : undefined;
  if (currentJob == null || typeof currentJob !== 'object') {
    return {};
  }
  const createdAt = 'createdAt' in currentJob ? currentJob.createdAt : undefined;
  const active = 'active' in currentJob ? currentJob.active : undefined;
  const verified = 'verified' in currentJob ? currentJob.verified : undefined;
  const status = 'status' in currentJob ? currentJob.status : undefined;
  return {
    ...(typeof createdAt === 'number' && { createdAt }),
    ...(typeof active === 'boolean' && { active }),
    ...(typeof verified === 'boolean' && { verified }),
    ...(isJobStatus(status) && { status }),
  };
}

/** The codes a subscription's run record refuses a turn with. */
const REFUSAL = /^[a-z_]{1,32}$/;

/**
 * The code of a turn a subscription's run record refused, matched by name and shape as the
 * mismatch above is matched by code: the record cannot hold the run's row yet, the delivery
 * already has a run, or the subscription is over its hourly cap. Undefined for anything else.
 */
function getRunRefusal(error: unknown): string | undefined {
  if (error == null || typeof error !== 'object') return undefined;
  if (!('name' in error) || error.name !== 'RunRefusal' || !('refusal' in error)) return undefined;
  const { refusal } = error;
  return typeof refusal === 'string' && REFUSAL.test(refusal) ? refusal : undefined;
}

/**
 * Logs why a resumable generation failed to start.
 *
 * A predecessor-fence rejection is an expected admission outcome, not a fault:
 * the store refused before replacing anything, an automatic continuation defers
 * without consuming an attempt, and a client restores its queued turn. Sibling
 * background-tool wake-ups for one conversation race this fence by design, so it
 * logs a concise warning.
 *
 * A turn a subscription's run record refused is expected too, and the subscription's host
 * already logged it once, as a warning that names the subscription and what happened. On a
 * deployment that cannot record runs yet every delivery is refused that way, so it is not
 * said again here above debug, and never with a stack. Every other initialization failure
 * stays an error.
 */
export function logGenerationStartFailure(
  error: unknown,
  context: GenerationStartFailureContext,
): void {
  const currentJob = getPredecessorMismatchState(error);
  const refusal = currentJob === undefined ? getRunRefusal(error) : undefined;
  if (refusal !== undefined) {
    logger.debug(
      `[ResumableAgentController] Run refused before it started (${refusal}): ${context.streamId}`,
    );
    return;
  }
  if (currentJob === undefined) {
    logger.error(`[ResumableAgentController] Initialization error: ${getSafeErrorText(error)}`);
    return;
  }
  const active =
    typeof currentJob.active === 'boolean'
      ? currentJob.active
      : currentJob.status === 'running' || currentJob.status === 'requires_action';
  logger.warn('[ResumableAgentController] Generation predecessor changed before creation', {
    streamId: context.streamId,
    conversationId: context.conversationId,
    continuation: context.continuation,
    active,
    ...(context.expectedPredecessorCreatedAt != null && {
      expectedPredecessorCreatedAt: context.expectedPredecessorCreatedAt,
    }),
    ...(currentJob.createdAt != null && { currentCreatedAt: currentJob.createdAt }),
    ...(currentJob.status != null && { currentStatus: currentJob.status }),
    ...(currentJob.verified === false && { verified: false }),
  });
}

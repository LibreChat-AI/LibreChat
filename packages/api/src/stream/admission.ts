import { logger } from '@librechat/data-schemas';
import type { GenerationPredecessorState, JobStatus } from './interfaces/IJobStore';
import { getSafeErrorMetadata, getSafeErrorText } from '../utils/errors';
import { JobPredecessorMismatchError } from './interfaces/IJobStore';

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

/** The shape of the codes a subscription's host refuses a turn with. */
const REFUSAL = /^[a-z_]{1,32}$/;

/**
 * The code of a turn a subscription's host refused, matched by its type's name and its code
 * as the mismatch above is matched by code, never by what its message says: the run record
 * refused it (it cannot hold the row yet, the delivery already has a run, the subscription
 * is over its hourly cap), or the subscription or its grant did (it is off or was edited,
 * its connection is not active, its owner lost the agent). Undefined for anything else,
 * including the same grant failure raised for a schedule or an MCP server.
 */
export function getRunRefusal(error: unknown): string | undefined {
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
 * A turn a subscription's host refused is expected too, and the host already logged it once,
 * as a warning that names the subscription and what happened. A subscription that is off, or
 * a deployment that cannot record runs yet, refuses every delivery that way, so it is not
 * said again here above debug, and never with a stack or under the MCP label of the grant
 * failure it extends. Every other initialization failure stays an error, a grant refusal
 * for a schedule or an MCP server included.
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

/**
 * Logs why a paused generation failed to resume. A turn a subscription's host refused, such
 * as the resume of a run whose subscription was turned off while it waited, was logged once
 * by that host and is not said again above debug. Every other failure is the error it was.
 */
export function logGenerationResumeFailure(error: unknown, streamId: string): void {
  const refusal = getRunRefusal(error);
  if (refusal !== undefined) {
    logger.debug(`[ResumeAgentController] Resume refused (${refusal}): ${streamId}`);
    return;
  }
  logger.error('[ResumeAgentController] Resume failed', getSafeErrorMetadata(error));
}

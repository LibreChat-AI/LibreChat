import { z } from 'zod';
import { logger, tenantStorage } from '@librechat/data-schemas';
import type {
  IUser,
  AllMethods,
  ResponseStorage,
  StoredResponseStatus,
} from '@librechat/data-schemas';
import type { Response } from 'express';
import type { BackgroundSignInRequiredReason } from '~/auth/background/errors';
import type { GenerationJobManager } from '~/stream/GenerationJobManager';
import type { RunHostSettings } from './settings';
import type { TurnGeneration } from './context';
import type { TicketLedger } from './ledger';
import type { RunTicket } from './ticket';
import {
  nameRefusal,
  getRefusalCode,
  getProviderRefusal,
  getOboFailureReason,
  isRetryableOboExchangeError,
} from '~/mcp/oauth/obo';
import {
  BACKGROUND_SIGN_IN_REQUIRED_CODE,
  BackgroundSignInRequiredError,
} from '~/auth/background/errors';
import { getSafeErrorMetadata } from '~/utils/errors';
import { getRunTicket, getRunTurn } from './context';
import { generationKey, turnSchema } from './ledger';
import { withSourceIdentity } from '~/app/service';
import { readRunTicket } from './ticket';

const reasons = [
  'missing',
  'expired',
  'idle',
  'refused',
  'unreadable',
  'identity_mismatch',
  'permission_lost',
  'not_eligible',
] as const satisfies readonly BackgroundSignInRequiredReason[];

interface RunQuestion {
  ticket: string;
  turn?: TurnGeneration;
}
/** What every question of a run to the web process carries. */
export const runQuestion: z.ZodObject<{
  ticket: z.ZodString;
  turn: z.ZodOptional<typeof turnSchema>;
}> = z.object({
  ticket: z.string(),
  /** The generation of a chat turn, for when the answer that named it was lost. */
  turn: turnSchema.optional(),
});
const refusalSchema = z.object({
  error: z.object({
    code: z.string(),
    reason: z.enum(reasons).optional(),
    retryable: z.boolean().optional(),
  }),
});

/** The web process refused a question. Carries its code only, never what a provider wrote. */
export class RunQuestionError extends Error {
  /** Where the exchange's own callers read a code they tell apart. */
  readonly oboFailureReason: string;

  constructor(
    readonly code: string,
    readonly retryable: boolean,
  ) {
    super(`The web process did not answer (${code})`);
    this.name = 'RunQuestionError';
    this.oboFailureReason = code;
  }
}

export type RunAsker = (path: string, question: object, signal?: AbortSignal) => Promise<unknown>;

/** The run process's side. Each question is asked once; whoever needs the answer may ask again. */
export function createRunAsker({
  web,
  tokenTimeoutMs,
}: Pick<RunHostSettings, 'web' | 'tokenTimeoutMs'>): RunAsker {
  return async (path, question, signal) => {
    const ticket = getRunTicket();
    if (!ticket) throw new RunQuestionError('missing_run_ticket', false);
    const timeout = AbortSignal.timeout(tokenTimeoutMs);
    let response: globalThis.Response;
    let answer: unknown;
    try {
      response = await fetch(new URL(path, web.url), {
        method: 'POST',
        redirect: 'error',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${web.token}` },
        body: JSON.stringify({ ...question, ticket, turn: getRunTurn() }),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      answer = await response.json();
    } catch {
      signal?.throwIfAborted();
      throw new RunQuestionError('unavailable', true);
    }
    if (response.ok) return answer;
    const refusal = refusalSchema.safeParse(answer);
    if (!refusal.success) throw new RunQuestionError('unavailable', response.status >= 500);
    const { code, reason, retryable = response.status >= 500 } = refusal.data.error;
    if (code === BACKGROUND_SIGN_IN_REQUIRED_CODE && reason) {
      throw new BackgroundSignInRequiredError(reason);
    }
    throw new RunQuestionError(code, retryable);
  };
}

export interface RunQuestionDependencies {
  signingSecret: () => string;
  isBanned: (userId: string) => Promise<boolean>;
  tickets: Pick<TicketLedger, 'read' | 'end' | 'follow'>;
  /** Says how far the generation of a chat turn is. */
  jobs: Pick<typeof GenerationJobManager, 'getGenerationSettlementState'>;
  db: Pick<AllMethods, 'findUser' | 'isAgentTriggerPrincipalActive'>;
  responses: Pick<ResponseStorage, 'readState'>;
}

/** The ticket or this deployment does not allow what a run asked for. Asking again changes nothing. */
export class RunRefusal extends Error {
  constructor(
    readonly code: string,
    readonly runId?: string,
  ) {
    super(`A run was refused (${code})`);
    this.name = 'RunRefusal';
  }
}

const ENDED: ReadonlySet<StoredResponseStatus> = new Set<StoredResponseStatus>([
  'completed',
  'failed',
  'incomplete',
  'cancelled',
]);

/** A chat turn names its generation long before this, or it began none. */
const TURN_START_MS = 10 * 60 * 1000;

export interface Admitted {
  run: RunTicket;
  user: IUser;
}

/** Answers one kind of question, for a run that may still ask. */
export type RunAnswers = <T extends RunQuestion>(
  schema: z.ZodType<T>,
  work: (admitted: Admitted, question: T) => Promise<object | null>,
  /** For what a run may still ask once it is over, however long ago. */
  options?: { afterEnd: true },
) => (req: { body?: unknown }, res: Response) => Promise<void>;

/**
 * The web side of every question. Whose run it is and whether it may still ask is read from the
 * ticket and from what this process noted, never from the question.
 */
export function createRunAnswers(
  graceMs: () => number,
  deps: RunQuestionDependencies,
): {
  admitQueue: (question: RunQuestion) => Promise<Admitted>;
  answer: RunAnswers;
} {
  /** When the run ended, or nothing while it goes on. A response that is gone ended long ago. */
  async function endOf(run: RunTicket, named?: TurnGeneration): Promise<number | undefined> {
    const { ticketId } = run;
    if (run.queued) {
      const response = await deps.responses.readState(run, run.runId);
      if (!response) return 0;
      return ENDED.has(response.status) ? response.updatedAt.getTime() : undefined;
    }
    const noted = await deps.tickets.read(ticketId);
    if (typeof noted === 'number') return noted;
    if (!run.turn) return undefined;
    const entry = noted ?? named;
    if (!entry) return run.issuedAt + TURN_START_MS;
    const job = await deps.jobs.getGenerationSettlementState(entry.streamId);
    if (job && (job.userId !== run.userId || job.tenantId !== run.tenantId)) {
      throw new RunRefusal('run_ended', run.runId);
    }
    const current = job?.createdAt === entry.createdAt ? job : undefined;
    // A recorded turn survives a resume. Only its first report needs to match the handover.
    if (!noted) {
      if (!current || (current.runTicketId != null && current.runTicketId !== ticketId)) {
        throw new RunRefusal('run_ended', run.runId);
      }
      await deps.tickets.follow(ticketId, entry);
    }
    if (current?.status === 'running' || current?.status === 'requires_action') return undefined;

    // Remember the first end even if the next message is itself replaced or cleaned up.
    const key = generationKey(entry.streamId, entry.createdAt);
    const recorded = await deps.tickets.read(key);
    if (typeof recorded === 'number') return recorded;
    const endedAt = current ? current.completedAt : job?.createdAt;
    await deps.tickets.end(key, endedAt);
    const end = await deps.tickets.read(key);
    return typeof end === 'number' ? end : 0;
  }

  /** The run and its user, while the run may still ask. */
  async function admit(
    { ticket, turn }: RunQuestion,
    afterEnd = false,
    purpose?: 'queue',
  ): Promise<Admitted> {
    const run = readRunTicket(ticket, deps.signingSecret(), purpose);
    if (!run) throw new RunRefusal('invalid_run_ticket');
    const { userId, tenantId } = run;
    const scope = { tenantId, userId };
    const [endedAt, found, isActive, banned] = await tenantStorage.run(scope, async () =>
      Promise.all([
        afterEnd ? undefined : endOf(run, turn),
        deps.db.findUser({ _id: userId }),
        deps.db.isAgentTriggerPrincipalActive(userId),
        deps.isBanned(userId),
      ]),
    );
    if (endedAt != null && endedAt + graceMs() <= Date.now()) {
      throw new RunRefusal('run_ended', run.runId);
    }
    if (!found || !isActive || banned || (found.tenantId ?? tenantId) !== tenantId) {
      throw new RunRefusal('run_user_unavailable', run.runId);
    }
    /** The stored account is a plain record, which has no `id` of its own. */
    return { run, user: Object.assign({}, withSourceIdentity(found), { id: userId }) };
  }

  const refuse = (
    res: Response,
    status: number,
    error: { code: string; reason?: BackgroundSignInRequiredReason; retryable?: boolean },
  ): void => void res.status(status).json({ error });

  /** What a provider or the store wrote can quote a credential, so only a code is passed on. */
  function fail(res: Response, error: unknown): void {
    if (error instanceof BackgroundSignInRequiredError) {
      return refuse(res, 403, { code: error.code, reason: error.reason });
    }
    if (error instanceof RunRefusal) {
      const { code, runId } = error;
      logger.warn('[agent host] A run was refused', { code, runId });
      return refuse(res, 403, { code: error.code });
    }
    logger.error(`[agent host] A run got no answer${nameRefusal(error)}`, {
      ...getSafeErrorMetadata(error),
      ...getProviderRefusal(error),
    });
    const retryable = isRetryableOboExchangeError(error);
    /** The run renews an ended sign-in token and names what is missing, so it is told why. */
    const code = getRefusalCode(error) ?? getOboFailureReason(error) ?? 'token_unavailable';
    refuse(res, retryable ? 503 : 502, { code, retryable });
  }

  const answer: RunAnswers = (schema, work, options) => async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return refuse(res, 400, { code: 'invalid_token_request' });
    try {
      const admitted = await admit(parsed.data, options?.afterEnd);
      const { userId, tenantId } = admitted.run;
      res.json(
        await tenantStorage.run({ tenantId, userId }, async () => work(admitted, parsed.data)),
      );
    } catch (error) {
      fail(res, error);
    }
  };
  return { admitQueue: (question) => admit(question, true, 'queue'), answer };
}

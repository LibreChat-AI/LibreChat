import { logger } from '@librechat/data-schemas';
import { ViolationTypes } from 'librechat-data-provider';
import type { AppConfig, StoredResponseRecord } from '@librechat/data-schemas';
import type { Agent, Agents } from 'librechat-data-provider';
import type { NextFunction, Response } from 'express';
import type {
  HeldBalance,
  CheckBalanceDeps,
  BalanceReservation,
  TakeOverBalanceDeps,
} from '~/middleware/checkBalance';
import type { GenerationJobManagerClass } from '~/stream/GenerationJobManager';
import type { BalanceAgentLookup } from './a2a/context';
import type { GenerationJob } from '~/types/stream';
import type { ServerRequest } from '~/types/http';
import {
  getBackgroundResponseWorkerAdmission,
  getBackgroundResponseWorkerRecord,
} from './responses/worker';
import { checkBalance, takeOverBalance, withBalanceReservations } from '~/middleware/checkBalance';
import { isPendingActionStale } from '~/stream/interfaces/IJobStore';
import { createErrorResponse } from './openai/service';
import { readResumeJob } from '~/schedules/resume';
import { updateChatTurnState } from './chat/state';
import { isUnbilledA2AAgent } from './a2a/context';
import { getBalanceConfig } from '~/app/config';
import { AgentRunBalanceError } from './errors';
import { countTokens } from '~/utils/tokenizer';

export type AgentRunBalanceDeps = Omit<CheckBalanceDeps & TakeOverBalanceDeps, 'balanceConfig'> & {
  /** Loads the current agent at the moment of the balance check. */
  getAgent?: BalanceAgentLookup;
};

interface Owner {
  /** Reaches `logViolation` when a run is refused, and keeps what the run holds. */
  req: object;
  res: unknown;
  /** The run's owner, whose balance pays for it. */
  user: string;
  appConfig?: Pick<AppConfig, 'balance' | 'endpoints'>;
}

export interface AgentRunBalanceParams extends Owner {
  /** The initialized primary agent: its model prices the estimate. */
  agent: {
    model?: string | null;
    endpoint?: string | null;
    /** A remote agent's run costs nothing here, so it is never held for. */
    sdk_runtime?: Agent['sdk_runtime'];
    endpointTokenConfig?: unknown;
    instructions?: string | null;
    model_parameters?: { model?: unknown };
  };
  /** What the caller sends the model: chat `messages`, or Responses `input` and `instructions`. */
  prompt: unknown;
}

/** A web chat turn, which has counted its whole prompt: instructions, history and files. */
export interface AgentTurnBalanceParams extends Owner {
  tokens: number;
  model?: string;
  endpoint?: string;
  endpointTokenConfig?: unknown;
}

/** The same admission as a run asks for it: whose request it is, its host knows. */
export type AgentRunAdmission = Omit<AgentRunBalanceParams, 'req' | 'res'>;

export interface DecisionHoldParams extends Owner {
  /** The paused response that the decision resumes. */
  record: StoredResponseRecord;
  intentId: string;
}

/** Whether a decision may be saved, and what frees its hold when it is not. */
export type DecisionHold = { ok: true; release: () => Promise<void> } | { ok: false };

type ResumeHandler = (
  req: ServerRequest,
  res: Response,
  next: NextFunction,
) => void | Promise<void>;

export interface ResumeAdmissionDeps {
  jobs: Pick<GenerationJobManagerClass, 'getJob'>;
  /** The generation protocol an answer about this job is given in. */
  getProtocol: (req: ServerRequest, job: GenerationJob) => number;
  /** The resume host. Settles only once the resumed run has, its usage recorded. */
  resume: ResumeHandler;
}

export interface AgentRunBalance {
  /**
   * Holds the estimated prompt cost of an API run against its owner's balance, as the chat UI
   * does before each turn, and resolves to the reservation the caller releases once the run's
   * usage is recorded. Resolves to `undefined` when balances are off. Throws
   * `AgentRunBalanceError` when the balance cannot cover the prompt, before any model call.
   */
  admit: (params: AgentRunBalanceParams) => Promise<BalanceReservation | undefined>;
  /**
   * Holds the prompt cost of a web chat turn the same way, from the tokens it has counted. A
   * refusal keeps the amounts `checkBalance` reports, which the chat page shows.
   */
  admitTurn: (params: AgentTurnBalanceParams) => Promise<BalanceReservation | undefined>;
  /**
   * Refuses a background response up front when its owner's balance is exhausted, so the caller
   * gets a 429 instead of a queued response that can only fail. The worker that later executes
   * it runs the full `admit` check.
   */
  admitBackground: (req: ServerRequest, res: Response, next: NextFunction) => Promise<void>;
  /**
   * Runs the resume host while holding what the paused turn held, whatever the decision: a
   * rejection calls the model as well. When the balance cannot cover it, the host does not run,
   * and it is the host that claims the approval: a refused one stays pending and can be decided
   * again. Only a live pause of this user is held for; every other request is the host's to
   * answer.
   */
  admitResume: (deps: ResumeAdmissionDeps) => ResumeHandler;
  /**
   * Holds what the paused background response held, before its decision is saved. The hold goes
   * by the decision's `intentId` and waits for the worker that resumes the response.
   */
  holdDecision: (params: DecisionHoldParams) => Promise<DecisionHold>;
  /** Takes over, for the worker of a resumed response, what `holdDecision` holds for it. */
  takeDecision: (req: ServerRequest) => Promise<BalanceReservation | undefined>;
  /** Frees what `holdDecision` holds for a response that ends without its worker. Never throws. */
  releaseDecision: (record: StoredResponseRecord) => Promise<void>;
}

/** Bounds the walk over caller-supplied content; deeper structure is not prompt text. */
const MAX_DEPTH = 8;

/** Text the model will read: strings, and the `text` and `content` of message parts. */
function collectText(value: unknown, out: string[], depth = 0): void {
  if (depth > MAX_DEPTH || value == null) return;
  if (typeof value === 'string') {
    if (value.length > 0) out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectText(item, out, depth + 1);
    return;
  }
  if (typeof value !== 'object') return;
  if ('text' in value) collectText(value.text, out, depth + 1);
  if ('content' in value) collectText(value.content, out, depth + 1);
}

/** Tokens of the text a run sends the model, before tools and history are added. */
export async function estimatePromptTokens(
  instructions: unknown,
  prompt: unknown,
): Promise<number> {
  const text: string[] = [];
  collectText(instructions, text);
  collectText(prompt, text);
  return countTokens(text.join('\n'));
}

function isRefusal(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  try {
    const parsed: unknown = JSON.parse(error.message);
    return parsed != null && typeof parsed === 'object' && 'type' in parsed
      ? parsed.type === 'token_balance'
      : false;
  } catch {
    return false;
  }
}

const insufficientQuota = createErrorResponse(
  new AgentRunBalanceError().message,
  'insufficient_quota',
  'insufficient_quota',
);

/** Whether the request decides the action this job waits on, and the job is the requester's. */
function isPausedFor(req: ServerRequest, job: GenerationJob): boolean {
  const { userId, tenantId, pendingAction } = job.metadata;
  const { actionId, generationCreatedAt } = req.body;
  return (
    job.status === 'requires_action' &&
    userId === req.user?.id &&
    (tenantId == null || tenantId === req.user?.tenantId) &&
    !isPendingActionStale({ pendingAction }) &&
    pendingAction?.actionId === actionId &&
    (generationCreatedAt == null || generationCreatedAt === job.createdAt)
  );
}

/** What the response held when it paused. Absent when balances were off then. */
function pausedCredits({ review }: StoredResponseRecord): number | undefined {
  if (!review?.pendingActionJSON) return undefined;
  const action: Agents.PendingAction | null = JSON.parse(review.pendingActionJSON);
  return action?.heldCredits;
}

const nothingHeld = async (): Promise<void> => undefined;

export function createAgentRunBalance(deps: AgentRunBalanceDeps): AgentRunBalance {
  const reserve = async (
    owner: Owner,
    txData: { model?: string; endpoint?: string; endpointTokenConfig?: unknown; amount: number },
    pricing: Pick<CheckBalanceDeps, 'getMultiplier'>,
    handoverId?: string,
  ): Promise<HeldBalance | undefined> => {
    const balanceConfig = getBalanceConfig(owner.appConfig);
    if (!balanceConfig?.enabled) return undefined;
    return checkBalance(
      {
        req: owner.req,
        res: owner.res,
        txData: { ...txData, user: owner.user, tokenType: 'prompt' },
        handoverId,
      },
      { ...deps, ...pricing, balanceConfig },
    );
  };

  /** Holds the cost of a turn, and keeps the amount for the pause the turn may end in. */
  const reserveTurn = async (
    owner: Owner,
    txData: Parameters<typeof reserve>[1],
  ): Promise<HeldBalance | undefined> => {
    const held = await reserve(owner, txData, deps);
    if (held) updateChatTurnState(owner.req, { heldCredits: held.credits, hold: held.hold });
    return held;
  };

  /** Holds credits, not tokens. One is refused only when nothing is left after any due refill. */
  const reserveCredits = (owner: Owner, credits?: number, handoverId?: string) =>
    reserve(
      owner,
      { amount: credits != null && credits > 0 ? credits : 1 },
      { getMultiplier: () => 1 },
      handoverId,
    );

  const isExhausted = async (owner: Owner): Promise<boolean> => {
    try {
      const probe = await reserveCredits(owner);
      await probe?.release();
      return false;
    } catch (error) {
      if (isRefusal(error)) return true;
      throw error;
    }
  };

  return {
    async admit({ agent, prompt, ...owner }) {
      if (!getBalanceConfig(owner.appConfig)?.enabled) return undefined;
      if (await isUnbilledA2AAgent(agent, owner.appConfig)) {
        // A pause records it, so that an exhausted balance does not keep the user from answering.
        updateChatTurnState(owner.req, { heldCredits: 0 });
        return undefined;
      }
      const model =
        agent.model ??
        (typeof agent.model_parameters?.model === 'string'
          ? agent.model_parameters.model
          : undefined);
      // At least one token: a free estimate (an image-only prompt) must not pass an
      // empty balance, which a reservation of zero would.
      const amount = Math.max(1, await estimatePromptTokens(agent.instructions, prompt));
      const { endpointTokenConfig } = agent;
      const endpoint = agent.endpoint ?? undefined;
      try {
        return await reserveTurn(owner, { model, endpoint, endpointTokenConfig, amount });
      } catch (error) {
        if (isRefusal(error)) throw new AgentRunBalanceError();
        throw error;
      }
    },
    admitTurn: ({ tokens, model, endpoint, endpointTokenConfig, ...owner }) =>
      reserveTurn(owner, { model, endpoint, endpointTokenConfig, amount: tokens }),
    admitBackground: async (req, res, next) => {
      const body: unknown = req.body;
      const background =
        body != null &&
        typeof body === 'object' &&
        'background' in body &&
        body.background === true;
      const user = req.user?.id;
      if (!background || !user || getBackgroundResponseWorkerRecord(req) != null) return next();
      try {
        const attached =
          'agent' in req ? (req as { agent?: Pick<Agent, 'sdk_runtime'> }).agent : undefined;
        const model =
          'model' in body && typeof (body as { model?: unknown }).model === 'string'
            ? (body as { model: string }).model
            : undefined;
        if (await isUnbilledA2AAgent(attached ?? model, req.config, deps.getAgent)) return next();
        if (!(await isExhausted({ req, res, user, appConfig: req.config }))) return next();
      } catch (error) {
        return next(error);
      }
      res.status(429).json(insufficientQuota);
    },
    admitResume:
      ({ jobs, getProtocol, resume }) =>
      async (req, res, next) => {
        const user = req.user?.id;
        const conversationId: unknown = req.body?.conversationId;
        if (
          !user ||
          typeof conversationId !== 'string' ||
          !conversationId ||
          !getBalanceConfig(req.config)?.enabled
        )
          return resume(req, res, next);
        let job: GenerationJob | undefined;
        try {
          job = await readResumeJob(req, conversationId, jobs);
        } catch (error) {
          return next(error);
        }
        if (!job || !isPausedFor(req, job)) return resume(req, res, next);
        const paused = job;
        try {
          if (await isUnbilledA2AAgent(paused.metadata.agent_id, req.config, deps.getAgent)) {
            return resume(req, res, next);
          }
        } catch (error) {
          return next(error);
        }
        const credits = paused.metadata.pendingAction?.heldCredits;
        await withBalanceReservations(async (holds) => {
          let held: HeldBalance | undefined;
          try {
            held = await holds.track(
              reserveCredits({ req, res, user, appConfig: req.config }, credits),
            );
          } catch (error) {
            if (!isRefusal(error)) return next(error);
            const generationProtocolVersion = getProtocol(req, paused);
            res.set('x-librechat-generation-protocol', String(generationProtocolVersion));
            res.status(429).json({ code: ViolationTypes.TOKEN_BALANCE, generationProtocolVersion });
            return;
          }
          updateChatTurnState(req, { heldCredits: credits, hold: held?.hold });
          await resume(req, res, next);
        });
      },
    holdDecision: async ({ record, intentId, ...owner }) => {
      if (!getBalanceConfig(owner.appConfig)?.enabled) return { ok: true, release: nothingHeld };
      if (await isUnbilledA2AAgent(record.agentId, owner.appConfig, deps.getAgent)) {
        return { ok: true, release: nothingHeld };
      }
      const credits = pausedCredits(record);
      const positive = credits != null && credits > 0 ? credits : undefined;
      try {
        const held = await reserveCredits(owner, positive, positive ? intentId : undefined);
        if (positive) return { ok: true, release: held?.release ?? nothingHeld };
        // Nothing to hand over: the worker estimates the cost and holds it, as a new run does.
        await held?.release();
        return { ok: true, release: nothingHeld };
      } catch (error) {
        if (isRefusal(error)) return { ok: false };
        throw error;
      }
    },
    takeDecision: async (req) => {
      const balanceConfig = getBalanceConfig(req.config);
      const admission = getBackgroundResponseWorkerAdmission(req);
      if (!balanceConfig?.enabled || !admission?.resume) return undefined;
      const credits = pausedCredits(admission.record);
      if (!credits) return undefined;
      const held = await takeOverBalance(
        { user: admission.record.userId, handoverId: admission.resume.intentId, credits },
        { ...deps, balanceConfig },
      );
      if (held) updateChatTurnState(req, { heldCredits: credits, hold: held.hold });
      return held;
    },
    releaseDecision: async (record) => {
      try {
        const credits = pausedCredits(record);
        if (!credits || !record.resume) return;
        const { userId: user, resume } = record;
        await deps.releaseBalanceReservation({
          user,
          reservationId: resume.intentId,
          amount: credits,
        });
      } catch (error) {
        logger.error('[Balance] Failed to release the hold of a response decision', { error });
      }
    },
  };
}

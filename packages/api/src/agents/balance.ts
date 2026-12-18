import type { AppConfig } from '@librechat/data-schemas';
import type { NextFunction, Response } from 'express';
import type { BalanceReservation, CheckBalanceDeps } from '~/middleware/checkBalance';
import type { ServerRequest } from '~/types/http';
import { getBackgroundResponseWorkerRecord } from './responses/worker';
import { checkBalance } from '~/middleware/checkBalance';
import { createErrorResponse } from './openai/service';
import { getBalanceConfig } from '~/app/config';
import { AgentRunBalanceError } from './errors';
import { countTokens } from '~/utils/tokenizer';

export type AgentRunBalanceDeps = Omit<CheckBalanceDeps, 'balanceConfig'>;

interface Owner {
  /** Reach `logViolation` when a run is refused. */
  req: unknown;
  res: unknown;
  /** The run's owner, whose balance pays for it. */
  user: string;
  appConfig?: Pick<AppConfig, 'balance'>;
}

export interface AgentRunBalanceParams extends Owner {
  /** The initialized primary agent: its model prices the estimate. */
  agent: {
    model?: string | null;
    endpoint?: string | null;
    endpointTokenConfig?: unknown;
    instructions?: string | null;
    model_parameters?: { model?: unknown };
  };
  /** What the caller sends the model: chat `messages`, or Responses `input` and `instructions`. */
  prompt: unknown;
}

/** The same admission as a run asks for it: whose request it is, its host knows. */
export type AgentRunAdmission = Omit<AgentRunBalanceParams, 'req' | 'res'>;

export interface AgentRunBalance {
  /**
   * Holds the estimated prompt cost of an API run against its owner's balance, as the chat UI
   * does before each turn, and resolves to the reservation the caller releases once the run's
   * usage is recorded. Resolves to `undefined` when balances are off. Throws
   * `AgentRunBalanceError` when the balance cannot cover the prompt, before any model call.
   */
  admit: (params: AgentRunBalanceParams) => Promise<BalanceReservation | undefined>;
  /** Whether balances are on and nothing is left after any due refill. Holds nothing. */
  isExhausted: (owner: Owner) => Promise<boolean>;
  /**
   * Refuses a background response up front when its owner's balance is exhausted, so the caller
   * gets a 429 instead of a queued response that can only fail. The worker that later executes
   * it runs the full `admit` check.
   */
  admitBackground: (req: ServerRequest, res: Response, next: NextFunction) => Promise<void>;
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

export function createAgentRunBalance(deps: AgentRunBalanceDeps): AgentRunBalance {
  const reserve = async (
    owner: Owner,
    txData: { model?: string; endpoint?: string; endpointTokenConfig?: unknown; amount: number },
    pricing: Pick<CheckBalanceDeps, 'getMultiplier'>,
  ): Promise<BalanceReservation | undefined> => {
    const balanceConfig = getBalanceConfig(owner.appConfig);
    if (!balanceConfig?.enabled) return undefined;
    try {
      return await checkBalance(
        {
          req: owner.req,
          res: owner.res,
          txData: { ...txData, user: owner.user, tokenType: 'prompt' },
        },
        { ...deps, ...pricing, balanceConfig },
      );
    } catch (error) {
      if (isRefusal(error)) throw new AgentRunBalanceError();
      throw error;
    }
  };

  const isExhausted = async (owner: Owner): Promise<boolean> => {
    try {
      // One credit at unit price: refused only when nothing is left after any due refill.
      const probe = await reserve(owner, { amount: 1 }, { getMultiplier: () => 1 });
      await probe?.release();
      return false;
    } catch (error) {
      if (error instanceof AgentRunBalanceError) return true;
      throw error;
    }
  };

  return {
    async admit({ agent, prompt, ...owner }) {
      if (!getBalanceConfig(owner.appConfig)?.enabled) return undefined;
      const model =
        agent.model ??
        (typeof agent.model_parameters?.model === 'string'
          ? agent.model_parameters.model
          : undefined);
      return reserve(
        owner,
        {
          model,
          endpoint: agent.endpoint ?? undefined,
          endpointTokenConfig: agent.endpointTokenConfig,
          // At least one token: a free estimate (an image-only prompt) must not pass an
          // empty balance, which a reservation of zero would.
          amount: Math.max(1, await estimatePromptTokens(agent.instructions, prompt)),
        },
        deps,
      );
    },
    isExhausted,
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
        if (!(await isExhausted({ req, res, user, appConfig: req.config }))) return next();
      } catch (error) {
        return next(error);
      }
      res.status(429).json(insufficientQuota);
    },
  };
}

import { DecisionError } from '@librechat/agents/decisions';
import type { DecisionModel, DecisionUsage } from '@librechat/agents/decisions';
import type { ToolRating } from 'librechat-data-provider';
import type { RatedCall } from './evidence';
import type { Teller } from './tell';
import { getQuestions, readRating } from './questions';
import { getSafeErrorMetadata } from '~/utils/errors';
import { warnOnce } from '~/endpoints/address';
import { getEvidence } from './evidence';

/** An answer is stored right after its run, so the first try to change it may come too early. */
const SAVE_DELAYS_MS = [0, 3_000];

export interface RaterLimits {
  charLimit: number;
  maxPerRun: number;
  timeoutMs: number;
}

export interface RaterOptions {
  model: DecisionModel;
  limits: RaterLimits;
  /** Stops the open ratings with the run. */
  signal: AbortSignal;
  /** The steps whose calls an earlier part of the answer has rated. */
  rated?: Iterable<string>;
  /** Charges what all ratings of the run used, once. */
  charge: (usage: Required<DecisionUsage>) => Promise<unknown>;
  /** Adds a rating to the stored answer. `false` when the answer is not stored yet. */
  save: (call: RatedCall, rating: ToolRating) => Promise<boolean>;
}

export interface ToolRater {
  /** Rates a call once. Never rejects: a call that cannot be rated has no rating. */
  rate(
    call: RatedCall,
    /** Shows the rating and puts it in the answer. One that comes after the run is also added to
     *  the stored answer, which may have been written without it. */
    show: (rating: ToolRating) => unknown,
  ): Promise<void>;
  /** Set when the agents of the run are told of doubts. */
  teller?: Teller;
  /** The run is over. Its answer does not wait for open ratings, and a stop ends them. */
  finish(aborted: boolean): void;
}

function warn(action: string, error: unknown): void {
  const { type, status } = getSafeErrorMetadata(error);
  const cause = error instanceof DecisionError ? error.failure : (status ?? type);
  warnOnce(`[toolRating] ${action}: ${cause}`);
}

/** Rates the tool calls of one run beside it: nothing in the run waits for a rating. */
export function createRater({
  save,
  model,
  rated,
  charge,
  signal,
  limits: { charLimit, maxPerRun, timeoutMs },
}: RaterOptions): ToolRater {
  const earlier = new Set(rated);
  const seen = new Set<string>();
  const used = { inputTokens: 0, outputTokens: 0 };
  const stopped = new AbortController();
  const stop = () => stopped.abort();
  if (signal.aborted) stop();
  else signal.addEventListener('abort', stop, { once: true });
  let open = 0;
  let over = false;

  const settle = async (): Promise<void> => {
    if (!over || open > 0 || used.inputTokens + used.outputTokens === 0) return;
    const usage = { ...used };
    used.inputTokens = used.outputTokens = 0;
    try {
      await charge(usage);
    } catch (error) {
      warn('What the ratings used was not recorded', error);
    }
  };

  const store = async (call: RatedCall, rating: ToolRating): Promise<void> => {
    for (const delay of SAVE_DELAYS_MS) {
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay).unref());
      if (await save(call, rating)) return;
    }
  };

  const ask = async (call: RatedCall): Promise<ToolRating | undefined> => {
    const evidence = getEvidence(call, charLimit);
    if (!evidence || seen.size >= maxPerRun || stopped.signal.aborted) return;
    seen.add(call.stepId);
    open++;
    try {
      const { answers, usage } = await model.decide({
        timeoutMs,
        state: evidence.state,
        label: 'tool-rating',
        signal: stopped.signal,
        questions: getQuestions(call.name),
      });
      used.inputTokens += usage?.inputTokens ?? 0;
      used.outputTokens += usage?.outputTokens ?? 0;
      if (!stopped.signal.aborted) return readRating(answers, evidence.gap);
    } catch (error) {
      if (!stopped.signal.aborted) warn('A tool call was not rated', error);
    } finally {
      open--;
      void settle();
    }
  };

  return {
    async rate(call, show) {
      if (seen.has(call.stepId) || earlier.has(call.stepId)) return;
      try {
        const rating = await ask(call);
        if (!rating) return;
        await show(rating);
        if (over) await store(call, rating);
      } catch (error) {
        warn('A rating was not kept', error);
      }
    },
    finish(aborted) {
      over = true;
      signal.removeEventListener('abort', stop);
      if (aborted) stop();
      void settle();
    },
  };
}

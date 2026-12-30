import { toolRatingTellSchema } from 'librechat-data-provider';
import type { ToolRating, TToolRatingTell } from 'librechat-data-provider';
import type { HookCallback } from '@librechat/agents';
import type { RatedCall } from './evidence';
import { isBudgetLow } from '../stepBudget';
import { readIntent } from '../intent';

export interface Doubt {
  call: RatedCall;
  /** Whose call it was. Only this agent is told. */
  agentId: string;
  rating: ToolRating;
  /** Keeps with the call that its agent was told. */
  mark: () => unknown;
}

/** Tells the agents of one run which of their own results a check doubts. */
export interface Teller {
  add(doubt: Doubt): void;
  /** Adds a note after a batch of tools. It never waits: a later doubt goes with a later batch. */
  hook(recursionLimit: number): HookCallback<'PostToolBatch'>;
}

/** All that a note says of a result. Nothing of the result itself goes into it. */
const REASONS: Record<NonNullable<ToolRating['reason']>, string> = {
  cut_off: 'the result was probably cut off before the part you needed',
  nothing_relevant: 'the result probably holds nothing of what you needed',
  only_part: 'the result probably holds only a part of what you needed',
  wrong_target: 'the result is probably about something else',
  other: 'the result probably does not show that this was done',
};

const LABEL_CHARS = 100;

/** The label is text the agent wrote, so it is quoted: one line, without quotes of its own. */
function quote(label: string): string {
  const text = label.replace(/["“”«»`\p{C}\p{Z}\s]+/gu, ' ').trim();
  const short = [...text].slice(0, LABEL_CHARS).join('');
  return `"${short}${short.length < text.length ? '…' : ''}"`;
}

export function buildDoubtNote(doubts: ReadonlyArray<Pick<Doubt, 'call' | 'rating'>>): string {
  const lines = doubts.map(
    ({ call, rating }) =>
      `${quote(readIntent(call.args) ?? '')}: ${REASONS[rating.reason ?? 'other']}.`,
  );
  const one = lines.length === 1;
  return [
    `System notice: an automatic check doubts ${one ? 'an earlier result' : 'earlier results'} of yours.`,
    ...lines,
    `If you still need ${one ? 'it' : 'them'}, look again. If not, go on.`,
  ].join(' ');
}

/** Nothing when the deployment does not tell its agents. */
export function createTeller(
  stored: Partial<TToolRatingTell> | undefined,
  /** The notes that an earlier part of the same answer had. */
  earlier = 0,
): Teller | undefined {
  if (stored?.enabled !== true) return;
  const { minDoubt, maxPerRun } = toolRatingTellSchema.parse(stored);
  const waiting = new Map<string, Doubt[]>();
  /** The agents whose next batch answers a note. */
  const answering = new Set<string>();
  /** The calls of such a batch: a doubt about them is no reason for another note. */
  const answers = new Set<string>();
  let notes = earlier;

  return {
    add(doubt) {
      const { probability } = doubt.rating;
      if (probability == null || 1 - probability < minDoubt || !readIntent(doubt.call.args)) return;
      waiting.set(doubt.agentId, [...(waiting.get(doubt.agentId) ?? []), doubt]);
    },
    hook(recursionLimit) {
      let rounds = 0;
      return async ({ agentId, executingAgentId, entries }) => {
        if (agentId != null || entries.length === 0) return {};
        rounds += 1;
        const own = executingAgentId ?? '';
        if (answering.delete(own)) {
          for (const { stepId } of entries) if (stepId) answers.add(stepId);
        }
        const doubts = (waiting.get(own) ?? []).filter(({ call }) => !answers.has(call.stepId));
        waiting.delete(own);
        /** With few steps left, the agent is asked to finish, which a note would contradict. */
        if (!doubts.length || notes >= maxPerRun || isBudgetLow(recursionLimit, rounds)) return {};
        notes += 1;
        answering.add(own);
        for (const { mark } of doubts) mark();
        return { additionalContext: buildDoubtNote(doubts) };
      };
    },
  };
}

import type { HumanInterruptPayload, RunInterruptResult } from '@librechat/agents';

/**
 * A pause that a review can settle. The SDK also has `tool_input`, which only a run with `toolsAsk`
 * can raise: a web chat, where the person answers under the tool call.
 */
export type ReviewInterrupt = RunInterruptResult<
  Exclude<HumanInterruptPayload, { type: 'tool_input' }>
>;

export function isReviewInterrupt(
  interrupt: RunInterruptResult | undefined,
): interrupt is ReviewInterrupt {
  const type = interrupt?.payload?.type;
  return type === 'tool_approval' || type === 'ask_user_question';
}

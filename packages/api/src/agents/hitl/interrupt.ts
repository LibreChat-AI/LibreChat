import type { HumanInterruptPayload, RunInterruptResult } from '@librechat/agents';

/**
 * A pause LibreChat can show and resume. The SDK also has `tool_input`, which it raises only for a
 * tool result with `inputRequired`. LibreChat does not return one yet.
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

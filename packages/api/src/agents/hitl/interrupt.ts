import type { RunInterruptResult } from '@librechat/agents';
import type { Agents } from 'librechat-data-provider';

/** A pause that a review can settle. What a tool asks is a form that our tool handler has read. */
export type ReviewInterrupt = RunInterruptResult<Agents.HumanInterruptPayload>;

export function isReviewInterrupt(
  interrupt: Partial<RunInterruptResult<{ type?: string }>> | undefined,
): interrupt is ReviewInterrupt {
  const type = interrupt?.payload?.type;
  return type === 'tool_approval' || type === 'ask_user_question' || type === 'tool_input';
}

import type { Agent } from '../types/agents';
import { isEphemeralAgentId } from '../parsers';

/** What the people and programs that use an agent may change for their own chat or request. */
export type CallerChange = 'parameters' | 'instructions';

type CallerAgent = { id?: string | null } & {
  [K in 'allow_parameter_overrides' | 'allow_caller_instructions']?: Agent[K];
};

/** What holds for an agent whose owner has not chosen. */
export const CALLER_DEFAULTS: Readonly<Record<CallerChange, boolean>> = {
  parameters: true,
  instructions: true,
};

/**
 * Whether whoever uses this agent may change its model parameters, or add instructions after its
 * own. A plain model chat has no owner who could forbid it.
 */
export function callerMay(agent: CallerAgent, change: CallerChange): boolean {
  if (isEphemeralAgentId(agent.id)) {
    return true;
  }
  const chosen =
    change === 'parameters' ? agent.allow_parameter_overrides : agent.allow_caller_instructions;
  return chosen ?? CALLER_DEFAULTS[change];
}

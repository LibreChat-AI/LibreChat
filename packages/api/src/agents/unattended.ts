import type { TurnToolApproval } from './hitl/unattended';
import type { AgentApprovalSource } from './hitl/modes';
import { createAgentToolApprovalSession } from './hitl/modes';

/**
 * The tool-approval rules of a chat run, for a side run the turn starts: the
 * policy, its hooks and the plugin hooks as resolved for the turn, and the approval modes saved
 * on its agents.
 */
export function resolveTurnToolApproval({
  agents,
  ...approval
}: Omit<TurnToolApproval, 'modes'> & {
  agents: readonly AgentApprovalSource[];
}): TurnToolApproval {
  return {
    ...approval,
    modes: createAgentToolApprovalSession({ agents }).hook,
  };
}

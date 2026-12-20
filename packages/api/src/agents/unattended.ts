import type { RunGrantIdentity } from 'librechat-data-provider';
import type { RunGrantExecution } from './authority/execution';
import type { TurnToolApproval } from './hitl/unattended';
import type { AgentApprovalSource } from './hitl/modes';
import type { PolicyAgent } from './authority/run';
import { createAgentToolApprovalSession } from './hitl/modes';
import { createRunPolicy } from './authority/run';

/**
 * Everything that decides a tool call in a chat run, for a side run the turn starts: the
 * policy, its hooks and the plugin hooks as resolved for the turn, the approval modes saved on
 * its agents, and the grant of a scheduled or event run.
 */
export function resolveTurnToolApproval({
  agents,
  grant,
  ...approval
}: Omit<TurnToolApproval, 'modes' | 'grant'> & {
  agents: readonly (AgentApprovalSource & PolicyAgent)[];
  grant?: RunGrantExecution<RunGrantIdentity>;
}): TurnToolApproval {
  return {
    ...approval,
    modes: createAgentToolApprovalSession({ agents }).hook,
    /** Not its receipt: a refused side run is not a failure of the turn it belongs to. */
    ...(grant && { grant: createRunPolicy(grant, agents).hook }),
  };
}

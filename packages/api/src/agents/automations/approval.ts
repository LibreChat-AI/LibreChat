import { CREATE_SCHEDULE, SCHEDULE_AGENT_LABEL } from 'librechat-data-provider';
import type { TAgentsEndpoint, TToolApprovalPolicy } from 'librechat-data-provider';
import type { HookCallback } from '@librechat/agents';
import type { AgentBuilderRunApproval } from '~/agents/builder';
import type { ToolHolder } from '~/agents/holders';
import {
  removeAgentBuilderTools,
  getAgentBuilderWriteApproval,
  resolveAgentBuilderRunApproval,
} from '~/agents/builder';
import { SCHEDULE_WRITE_TOOL_NAMES, isScheduleTool } from '~/schedules/names';
import { isToolAllowAlwaysEligible } from '~/agents/hitl/allow';
import { heldTools, removeHeldTools } from '~/agents/holders';

type Roots = readonly (ToolHolder | null | undefined)[];

interface RunApprovalInput {
  config:
    | (Pick<TAgentsEndpoint, 'builder' | 'toolApproval'> &
        Partial<Pick<TAgentsEndpoint, 'schedule'>>)
    | undefined;
  agents: Roots;
  /** Whether a person follows the run and its approval cards can pause it. */
  approvalCard: boolean;
  /** Whether the run executes under a grant (a schedule's). */
  grant?: boolean;
  /** Tools the person allowed for the rest of this chat. */
  allows?: readonly string[];
}

/**
 * How a run treats `create_schedule` under the operator's policy, before it is known who sees it.
 * The rule is that of the Agent Builder's write tools, except that `bypass`, which turns the
 * questions off for every other tool, leaves this one. `enabled: false` turns the approval
 * machinery itself off, and `dontAsk` denies what is not listed, so neither has a way to ask.
 */
export function scheduleApproval(
  policy: TToolApprovalPolicy | undefined,
): ReturnType<typeof getAgentBuilderWriteApproval> {
  const asking = policy?.mode === 'bypass' ? { ...policy, mode: undefined } : policy;
  return getAgentBuilderWriteApproval(asking, CREATE_SCHEDULE);
}

/**
 * Decides, at run start, whether the run asks before it creates a schedule. It does unless the
 * operator allows the tool, or the person chose "Always allow" for it in this chat. Where
 * nobody sees the question the run may not hold the tool at all, and `list_schedules` says why.
 */
function resolveScheduleApproval({
  config,
  agents,
  approvalCard,
  grant = false,
  allows = [],
}: RunApprovalInput): AgentBuilderRunApproval {
  if (grant && config?.schedule?.unattended !== true) {
    return { asks: [], removed: [...SCHEDULE_WRITE_TOOL_NAMES] };
  }
  const policy = config?.toolApproval;
  const approval = scheduleApproval(policy);
  if (approval === 'allow') return { asks: [], removed: [] };
  if (approval === 'blocked' || !approvalCard) return { asks: [], removed: [CREATE_SCHEDULE] };
  if (allows.includes(CREATE_SCHEDULE) && isToolAllowAlwaysEligible(policy, CREATE_SCHEDULE)) {
    return { asks: [], removed: [] };
  }
  const asks = heldTools(agents, [CREATE_SCHEDULE], isScheduleTool);
  /** The policy is fixed when the run is built, so one that arrives later could not ask. */
  return { asks, removed: asks.length > 0 ? [] : [CREATE_SCHEDULE] };
}

/** The tools that ask before each call whatever the approval mode, and those the run may not hold. */
export function resolveRunApproval(input: RunApprovalInput): AgentBuilderRunApproval {
  const builder = resolveAgentBuilderRunApproval(input);
  const schedule = resolveScheduleApproval(input);
  return {
    asks: [...builder.asks, ...schedule.asks],
    removed: [...builder.removed, ...schedule.removed],
  };
}

/**
 * Words the question for a new schedule: it names the agent that will run, which the call's
 * arguments do not. It offers no edited call, so what runs is what the person read; a changed
 * request is a new call, which asks again.
 */
export function createScheduleReview(
  nameOf: (agentId: string | undefined) => string | null | undefined,
): HookCallback<'PreToolUse'> {
  return ({ toolName, executingAgentId }) => {
    if (toolName !== CREATE_SCHEDULE) return {};
    const agent = nameOf(executingAgentId) || executingAgentId;
    return {
      decision: 'ask',
      allowedDecisions: ['approve', 'reject', 'respond'],
      ...(agent && { reason: `${SCHEDULE_AGENT_LABEL}${agent}` }),
    };
  };
}

/** Takes the tools a run may not hold from every agent reachable from `roots`, in place. */
export function removeRunTools(roots: Roots, names: readonly string[]): void {
  removeAgentBuilderTools(roots, names);
  removeHeldTools(roots, names, isScheduleTool);
}

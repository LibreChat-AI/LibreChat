import { isDeepStrictEqual } from 'node:util';
import {
  SUBSCRIBE,
  scheduleReason,
  CREATE_SCHEDULE,
  AgentCapabilities,
  followTermsSchema,
  subscribeReason,
  toolNeedsSchema,
} from 'librechat-data-provider';
import type {
  Agent,
  TAgentsEndpoint,
  TAutomationLimits,
  TToolApprovalPolicy,
  ToolApprovalGrantBinding,
} from 'librechat-data-provider';
import type { HookCallback, LCTool, PreToolUseHookOutput } from '@librechat/agents';
import type { AgentBuilderRunApproval } from '~/agents/builder';
import type { ToolHolder } from '~/agents/holders';
import {
  removeAgentBuilderTools,
  getAgentBuilderWriteApproval,
  resolveAgentBuilderRunApproval,
} from '~/agents/builder';
import {
  isSubscribeTool,
  SUBSCRIBE_WRITE_TOOL_NAMES,
  SUBSCRIBE_TOOL_DESCRIPTIONS,
} from '~/agents/events/names';
import {
  isScheduleTool,
  SCHEDULE_WRITE_TOOL_NAMES,
  SCHEDULE_TOOL_DESCRIPTIONS,
} from '~/schedules/names';
import { DEFAULT_HOOK_TIMEOUT_MS, HOOK_TIMEOUT_GRACE_MS } from '~/agents/hitl/hooks';
import { getToolApprovalExecutionScope } from '~/tools/approval';
import { isToolAllowAlwaysEligible } from '~/agents/hitl/allow';
import { heldTools, removeHeldTools } from '~/agents/holders';
import { grantNeeds } from '~/agents/authority/markers';
import { resolveScheduleToolLimits } from './settings';
import { withTimeout } from '~/utils/promise';

type Roots = readonly (ToolHolder | null | undefined)[];

interface RunApprovalInput {
  config:
    | (Pick<TAgentsEndpoint, 'builder' | 'toolApproval'> &
        Partial<Pick<TAgentsEndpoint, 'schedule' | 'subscribe'>>)
    | undefined;
  agents: Roots;
  /** Whether a person follows the run and its approval cards can pause it. */
  approvalCard: boolean;
  /** Whether the run executes under a grant (a schedule's). */
  grant?: boolean;
  /** Tools the person allowed for the rest of this chat. */
  allows?: readonly string[];
}

/** The tools of one automation capability, as an approval and the tool loader need to know them. */
export interface AutomationToolFamily {
  /** Also the name of its block under `endpoints.agents`. */
  capability: AgentCapabilities.schedule | AgentCapabilities.subscribe;
  /** The tool that creates, which asks the person first. */
  asks: string;
  /** Every tool that changes something. */
  writes: readonly string[];
  descriptions: Readonly<Record<string, string>>;
  /** Words the question about a call of `asks`. */
  reason?: (
    agent: string,
    call: {
      input: Record<string, unknown>;
      config: RunApprovalInput['config'];
      limits?: TAutomationLimits;
      /** Set where the person chooses the tools with the yes. */
      agentId?: string;
      /** Set where the runs use all the agent has, with nothing to choose. */
      allTools?: boolean;
    },
  ) => string;
  isOwn: (definition: Pick<LCTool, 'name' | 'description'> | undefined) => boolean;
}

export const SCHEDULE_FAMILY: AutomationToolFamily = {
  capability: AgentCapabilities.schedule,
  asks: CREATE_SCHEDULE,
  writes: SCHEDULE_WRITE_TOOL_NAMES,
  descriptions: SCHEDULE_TOOL_DESCRIPTIONS,
  /** The person approves an end that the server adds, so the question names it. It is counted
   *  from the approval, so it is the same when a paused run asks again. */
  reason: (agent, { input, config, limits, agentId, allTools }) =>
    scheduleReason(
      agent,
      input.cron != null && input.until == null
        ? resolveScheduleToolLimits(config?.schedule, limits).maxDays
        : undefined,
      { agentId, allTools },
    ),
  isOwn: isScheduleTool,
};

export const SUBSCRIBE_FAMILY: AutomationToolFamily = {
  capability: AgentCapabilities.subscribe,
  asks: SUBSCRIBE,
  writes: SUBSCRIBE_WRITE_TOOL_NAMES,
  descriptions: SUBSCRIBE_TOOL_DESCRIPTIONS,
  isOwn: isSubscribeTool,
};

const FAMILIES: readonly AutomationToolFamily[] = [SCHEDULE_FAMILY, SUBSCRIBE_FAMILY];

/**
 * How a run treats a tool that creates an automation under the operator's policy, before it is
 * known who sees it. The rule is that of the Agent Builder's write tools, except that `bypass`,
 * which turns the questions off for every other tool, leaves this one. `enabled: false` turns
 * the approval machinery itself off, and `dontAsk` denies what is not listed, so neither has a
 * way to ask.
 */
export function automationApproval(
  policy: TToolApprovalPolicy | undefined,
  name: string,
): ReturnType<typeof getAgentBuilderWriteApproval> {
  const asking = policy?.mode === 'bypass' ? { ...policy, mode: undefined } : policy;
  return getAgentBuilderWriteApproval(asking, name);
}

/**
 * Decides, at run start, whether the run asks before it creates an automation. It does unless
 * the operator allows the tool, or the person chose "Always allow" for it in this chat. Where
 * nobody sees the question the run may not hold the tool at all, and the tool that lists says
 * why.
 */
function resolveFamilyApproval(
  { capability, asks: name, writes, isOwn }: AutomationToolFamily,
  { config, agents, approvalCard, grant = false, allows = [] }: RunApprovalInput,
): AgentBuilderRunApproval {
  if (grant && config?.[capability]?.unattended !== true) {
    return { asks: [], removed: [...writes] };
  }
  const policy = config?.toolApproval;
  const approval = automationApproval(policy, name);
  if (approval === 'allow') return { asks: [], removed: [] };
  if (approval === 'blocked' || !approvalCard) return { asks: [], removed: [name] };
  if (allows.includes(name) && isToolAllowAlwaysEligible(policy, name)) {
    return { asks: [], removed: [] };
  }
  const asks = heldTools(agents, [name], isOwn);
  /** The policy is fixed when the run is built, so one that arrives later could not ask. */
  return { asks, removed: asks.length > 0 ? [] : [name] };
}

/** Whether a tool creates an automation, which a run may be told to ask about each time. */
export function createsAutomation(name: string): boolean {
  return FAMILIES.some(({ asks }) => asks === name);
}

/** The tools that ask before each call whatever the approval mode, and those the run may not hold. */
export function resolveRunApproval(input: RunApprovalInput): AgentBuilderRunApproval {
  const decided = [
    resolveAgentBuilderRunApproval(input),
    ...FAMILIES.map((family) => resolveFamilyApproval(family, input)),
  ];
  return {
    asks: decided.flatMap(({ asks }) => asks),
    removed: decided.flatMap(({ removed }) => removed),
  };
}

export type PreviewFollow = (input: {
  agentId: string;
  conversationId?: string;
  args: Record<string, unknown>;
  limits?: TAutomationLimits;
  signal: AbortSignal;
}) => Promise<object | null>;

const ask = (reason?: string): PreToolUseHookOutput => ({
  decision: 'ask',
  allowedDecisions: ['approve', 'reject', 'respond'],
  ...(reason && { reason }),
});

async function reviewFollow(
  preview: PreviewFollow,
  agent: string,
  input: Parameters<PreviewFollow>[0],
  resuming: boolean,
) {
  try {
    // Finish before the SDK converts a timed-out hook into an unverified question.
    const reply = await withTimeout(
      preview(input),
      DEFAULT_HOOK_TIMEOUT_MS - HOOK_TIMEOUT_GRACE_MS,
    );
    const terms = followTermsSchema.safeParse(reply && 'terms' in reply && reply.terms);
    if (terms.success) {
      // Adding a newly viable call would invalidate every reviewed proposal in this batch.
      if (resuming) {
        return { decision: 'deny' as const, reason: 'This follow was not reviewed. Ask again.' };
      }
      const needs = toolNeedsSchema.safeParse(input.args.needs);
      // Preserve the approved upper bound even if an operator raises the limit during the pause.
      return {
        ...ask(subscribeReason(agent, terms.data)),
        updatedInput: {
          ...input.args,
          ...(needs.success && { needs: grantNeeds(needs.data) }),
          days: terms.data.days,
          ...(reply && 'approvalKey' in reply && { approvalKey: reply.approvalKey }),
        },
      };
    }
    if (reply && ('error' in reply || 'following' in reply)) {
      return { decision: 'deny' as const, reason: JSON.stringify(reply) };
    }
  } catch {
    // No provider or broker diagnostics belong in the model's answer.
  }
  return {
    decision: 'deny' as const,
    reason: 'The service cannot be reached at the moment. Try again later.',
  };
}

type FollowProposals = Map<string, Record<string, unknown>>;

type ToolInput = Parameters<HookCallback<'PreToolUse'>>[0];

const callKey = ({ runId, executingAgentId, executionContext, toolUseId }: ToolInput) =>
  JSON.stringify([
    runId,
    executingAgentId,
    getToolApprovalExecutionScope(executionContext),
    toolUseId,
  ]);

/** The SDK applies the last host rewrite after all ordinary hooks have run in parallel.
 * Its final phase can refuse a changed proposal but cannot replace its arguments. */
export function createFollowCheck(proposals: FollowProposals): HookCallback<'PreToolUse'> {
  return (call) => {
    if (call.toolName !== SUBSCRIBE) return {};
    const key = callKey(call);
    const proposed = proposals.get(key);
    if (!proposed) return {};
    proposals.delete(key);
    if (isDeepStrictEqual(call.toolInput, proposed)) return {};
    return {
      decision: 'deny',
      reason:
        'A tool rule changed the follow after its details were checked. Nothing was followed.',
    };
  };
}

/**
 * Words the question for a new automation, or undefined for a run that asks about none: it names
 * the agent that will run and an end that the server adds, which the call's arguments do not. It
 * offers no edited call, so what runs is what the person read; a changed request is a new call,
 * which asks again.
 */
export function createAutomationReview(
  asks: readonly string[],
  agentOf: (
    agentId: string | undefined,
  ) => (Pick<Partial<Agent>, 'id' | 'name' | 'tool_options'> & ToolHolder) | undefined,
  config?: RunApprovalInput['config'],
  preview?: PreviewFollow,
  conversationId?: string,
  replay?: ReadonlyMap<string, ToolApprovalGrantBinding | undefined>,
  proposals?: FollowProposals,
  /** What the card of a new schedule says of tools: it asks for them, or the runs have all. */
  tools?: 'choose' | 'all',
): HookCallback<'PreToolUse'> | undefined {
  const families = FAMILIES.filter((family) => asks.includes(family.asks));
  if (families.length === 0 && !preview) return undefined;
  return (call, signal) => {
    const { toolName, toolInput: input, executingAgentId, toolUseId, executionContext } = call;
    const family = families.find((candidate) => candidate.asks === toolName);
    if (family == null) {
      // A new call under a remembered or configured allow needs no past approval.
      if (
        toolName === SUBSCRIBE &&
        input.approvalKey != null &&
        !replay?.has(toolUseId) &&
        SUBSCRIBE_FAMILY.isOwn(agentOf(executingAgentId)?.toolRegistry?.get(toolName))
      ) {
        const { approvalKey: _previous, ...args } = input;
        return { updatedInput: args };
      }
      return {};
    }
    const agent = agentOf(executingAgentId);
    const name = agent?.name || executingAgentId;
    const limits = agent?.tool_options?.[family.capability]?.limits;
    if (family === SUBSCRIBE_FAMILY) {
      if (!agent?.id || !preview || !family.isOwn(agent.toolRegistry?.get(toolName))) {
        return { decision: 'deny', reason: 'Subscriptions are unavailable for this agent.' };
      }
      // Resume rebuilds the interrupt to consume the person's answer. Keep it an ask,
      // including for rejection. Execution rechecks access and can refresh a sign-in.
      const binding = replay?.get(toolUseId);
      if (
        replay?.has(toolUseId) &&
        (!binding ||
          (binding.agentId === agent.id &&
            binding.toolName === toolName &&
            binding.executionScope === getToolApprovalExecutionScope(executionContext)))
      ) {
        return ask();
      }
      // A new call may repeat a previous tool result. Only the preview may supply its key.
      const { approvalKey: _previous, ...args } = input;
      return reviewFollow(
        preview,
        name || agent.id,
        {
          agentId: agent.id,
          conversationId,
          args,
          limits,
          signal,
        },
        Boolean(replay?.size),
      ).then((result) => {
        if ('updatedInput' in result && result.updatedInput) {
          proposals?.set(callKey(call), structuredClone(result.updatedInput));
        }
        return result;
      });
    }
    const agentId = tools === 'choose' ? agent?.id : undefined;
    const needs = toolNeedsSchema.safeParse(agentId && input.needs);
    return {
      ...ask(
        name &&
          family.reason?.(name, { input, config, limits, agentId, allTools: tools === 'all' }),
      ),
      ...(needs.success && { updatedInput: { ...input, needs: grantNeeds(needs.data) } }),
    };
  };
}

/** Takes the tools a run may not hold from every agent reachable from `roots`, in place. */
export function removeRunTools(roots: Roots, names: readonly string[]): void {
  removeAgentBuilderTools(roots, names);
  for (const { isOwn } of FAMILIES) removeHeldTools(roots, names, isOwn);
}

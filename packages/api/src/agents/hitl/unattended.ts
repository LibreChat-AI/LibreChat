import { HookRegistry } from '@librechat/agents';
import type { TToolApprovalPolicy } from 'librechat-data-provider';
import type { PreToolUseHookInput } from '@librechat/agents';
import type { ResolvedToolApprovalHook, ToolApprovalHookContext } from './hooks';
import type { PluginHookSource } from '~/agents/hooks/source';
import { isToolApprovalPauseCapable, isToolBlockedByApprovalPolicy } from './policy';
import { buildHITLRunWiring } from './runtime';

/** The tool-approval rules a chat turn resolved, for a side run the turn starts. */
export interface TurnToolApproval {
  policy?: TToolApprovalPolicy;
  /** Resolved against the turn's context; omit to resolve the registered hooks here. */
  hooks?: readonly ResolvedToolApprovalHook[];
  /** Deployment plugin hooks, which apply whatever the policy says. */
  plugins?: PluginHookSource;
}

/**
 * Whether the static policy alone lets a tool run with nobody to ask. Hooks can only
 * tighten that answer, so a tool refused here never runs in an unattended run.
 */
export function canRunUnattended(
  policy: TToolApprovalPolicy | undefined,
  toolName: string,
): boolean {
  return (
    !isToolBlockedByApprovalPolicy(policy, toolName) &&
    !isToolApprovalPauseCapable(policy, false, [toolName])
  );
}

/**
 * The `PreToolUse` hooks for a run that acts for a chat turn but cannot pause. Register them
 * without `humanInTheLoop`: the SDK then blocks an `ask` like a `deny`. Every hook sees the
 * turn's agent as the caller, so a rule written for that agent also holds here.
 */
export function buildUnattendedApprovalHooks({
  approval,
  context,
  agentId,
  toolNames,
}: {
  approval: TurnToolApproval;
  context: ToolApprovalHookContext;
  agentId?: string;
  toolNames: readonly string[];
}): HookRegistry | undefined {
  const rules =
    buildHITLRunWiring(approval.policy, context, [], approval.hooks)?.hooks ?? new HookRegistry();
  const { plugins } = approval;
  if (plugins?.hasToolApprovalHooks?.(toolNames) ?? plugins?.hasHooks()) {
    plugins?.register({
      registry: rules,
      context: {
        /** Its own `once` scope: a hook spent here must still fire in the chat run. */
        sessionId: `${context.conversationId}:unattended`,
        userId: context.userId,
        agentType: agentId,
      },
      askDecisionSupported: false,
    });
  }

  /** Only tool decisions carry over; a plugin's session and stop hooks belong to the chat run. */
  const matchers = rules.getMatchers('PreToolUse');
  if (matchers.length === 0) {
    return undefined;
  }
  /** One copy per call: the plugin runtime recognizes a repeated handler by its input object. */
  const inputs = new WeakMap<PreToolUseHookInput, PreToolUseHookInput>();
  const asTurnAgent = (input: PreToolUseHookInput): PreToolUseHookInput => {
    if (agentId == null) {
      return input;
    }
    const known = inputs.get(input);
    if (known) {
      return known;
    }
    const adjusted = { ...input, agentId, executingAgentId: agentId };
    inputs.set(input, adjusted);
    return adjusted;
  };
  const registry = new HookRegistry();
  for (const matcher of matchers) {
    registry.register('PreToolUse', {
      ...matcher,
      hooks: matcher.hooks.map((hook) => (input, signal) => hook(asTurnAgent(input), signal)),
    });
  }
  return registry;
}

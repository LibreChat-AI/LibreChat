import { HookRegistry } from '@librechat/agents';
import type { TToolApprovalPolicy } from 'librechat-data-provider';
import type { ResolvedToolApprovalHook, ToolApprovalHookContext } from './hooks';
import { isToolApprovalPauseCapable, isToolBlockedByApprovalPolicy } from './policy';
import { getPluginHookSource } from '~/agents/hooks/source';
import { buildHITLRunWiring } from './runtime';

/** The tool-approval rules a chat turn resolved, for a side run the turn starts. */
export interface TurnToolApproval {
  policy?: TToolApprovalPolicy;
  /** Resolved against the turn's context; omit to resolve the registered hooks here. */
  hooks?: readonly ResolvedToolApprovalHook[];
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
  const plugins = getPluginHookSource();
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
  const registry = new HookRegistry();
  for (const matcher of matchers) {
    registry.register('PreToolUse', {
      ...matcher,
      hooks: matcher.hooks.map(
        (hook) => (input, signal) =>
          hook(agentId == null ? input : { ...input, agentId, executingAgentId: agentId }, signal),
      ),
    });
  }
  return registry;
}

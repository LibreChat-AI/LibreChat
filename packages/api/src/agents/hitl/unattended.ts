import { HookRegistry, DEFAULT_HOOK_TIMEOUT_MS } from '@librechat/agents';
import type { HookCallback, PreToolUseHookInput, PreToolUseHookOutput } from '@librechat/agents';
import type { TToolApprovalPolicy } from 'librechat-data-provider';
import type { ResolvedToolApprovalHook, ToolApprovalHookContext } from './hooks';
import type { PluginHookSource } from '~/agents/hooks/source';
import { isHITLEnabled, isToolApprovalPauseCapable, isToolBlockedByApprovalPolicy } from './policy';
import { buildHITLRunWiring } from './runtime';

/** The tool-approval rules a chat turn resolved, for a side run the turn starts. */
export interface TurnToolApproval {
  policy?: TToolApprovalPolicy;
  /** Resolved against the turn's context; omit to resolve the registered hooks here. */
  hooks?: readonly ResolvedToolApprovalHook[];
  /** Deployment plugin hooks, which apply whatever the policy says. */
  plugins?: PluginHookSource;
  /** Approval modes saved on the turn's agents; like `hooks`, they need an enabled policy. */
  modes?: HookCallback<'PreToolUse'>;
  /** What the grant of a scheduled or event run allows, whatever the policy says. */
  grant?: HookCallback<'PreToolUse'>;
}

/** Keeps the SDK's own limit behind ours: it lets the tool run when a hook reaches that one. */
const SETTLE_MS = 5_000;
const UNDECIDED: PreToolUseHookOutput = {
  decision: 'deny',
  reason: 'Approval policy could not be evaluated',
};

/** The SDK skips a hook that throws or runs out of time; here either one refuses the call. */
function failClosed(hook: HookCallback<'PreToolUse'>, limit: number): HookCallback<'PreToolUse'> {
  return async (input, signal) => {
    const deadline = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const expired = new Promise<PreToolUseHookOutput>((resolve) => {
      timer = setTimeout(() => {
        /** Answered before the abort, which a hook may take as its cue to abstain. */
        resolve(UNDECIDED);
        deadline.abort();
      }, limit);
    });
    const decide = async () => hook(input, AbortSignal.any([signal, deadline.signal]));
    try {
      return await Promise.race([expired, decide()]);
    } catch {
      return UNDECIDED;
    } finally {
      clearTimeout(timer);
    }
  };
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
 * without `humanInTheLoop`: the SDK then blocks an `ask` like a `deny`. A hook that fails
 * blocks the call too. Every hook sees the turn's agent as the caller, so a rule written for
 * that agent also holds here.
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
  const { plugins, modes, grant } = approval;
  const rules =
    buildHITLRunWiring(approval.policy, context, [], approval.hooks)?.hooks ?? new HookRegistry();
  if (modes && isHITLEnabled(approval.policy)) {
    rules.register('PreToolUse', { hooks: [modes] });
  }
  if (grant) {
    rules.register('PreToolUse', { hooks: [grant] });
  }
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
    const limit = matcher.timeout ?? DEFAULT_HOOK_TIMEOUT_MS;
    registry.register('PreToolUse', {
      ...matcher,
      timeout: limit + SETTLE_MS,
      hooks: matcher.hooks.map((hook) =>
        failClosed((input, signal) => hook(asTurnAgent(input), signal), limit),
      ),
    });
  }
  return registry;
}

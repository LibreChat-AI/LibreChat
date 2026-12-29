import {
  HOOK_FAILURE_APPROVAL_REASON,
  DEFAULT_PLUGIN_GUARD_FAILURE,
} from 'librechat-data-provider';
import type { PluginGuardFailure } from 'librechat-data-provider';
import type { PreToolUseHookOutput } from '@librechat/agents';

/** A hook that gave no answer. The message reaches logs and the model: never what the hook wrote. */
export class PluginHookFailure extends Error {
  readonly name = 'PluginHookFailure';

  constructor(
    message: string,
    /** It ran out of its time. */
    readonly slow: boolean = false,
  ) {
    super(message);
  }
}

export interface GuardFailure {
  plugin: string;
  message: string;
  /** What the plugin demands for this guard. */
  demand?: PluginGuardFailure;
  /** The guard ran out of its time. */
  slow?: boolean;
}

export type GuardFailureRule = (failure: GuardFailure) => PreToolUseHookOutput;

const STRICTNESS: Readonly<Record<PluginGuardFailure, number>> = { allow: 0, ask: 1, deny: 2 };

/** The operator's rule, tightened by what the plugin demands. */
export function tightenGuardFailure(
  rule: PluginGuardFailure = DEFAULT_PLUGIN_GUARD_FAILURE,
  demand: PluginGuardFailure = rule,
): PluginGuardFailure {
  return STRICTNESS[demand] > STRICTNESS[rule] ? demand : rule;
}

/** What a failed guard means for a tool call. */
export function createGuardFailureRule({
  onGuardFailure,
  canAsk,
}: {
  onGuardFailure?: PluginGuardFailure;
  canAsk: boolean;
}): GuardFailureRule {
  return ({ plugin, message, demand }) => {
    const rule = tightenGuardFailure(onGuardFailure, demand);
    if (rule === 'allow') {
      return {};
    }
    if (rule === 'ask' && canAsk) {
      return { decision: 'ask', reason: HOOK_FAILURE_APPROVAL_REASON, failed: true };
    }
    return { decision: 'deny', reason: `A guard of the plugin "${plugin}" ${message}` };
  };
}

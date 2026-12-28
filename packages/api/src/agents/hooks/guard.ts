import {
  HOOK_FAILURE_APPROVAL_REASON,
  DEFAULT_PLUGIN_GUARD_FAILURE,
} from 'librechat-data-provider';
import type { PluginGuardFailure } from 'librechat-data-provider';
import type { PreToolUseHookOutput } from '@librechat/agents';

/** A hook that gave no answer. The message reaches logs and the model: never what the hook wrote. */
export class PluginHookFailure extends Error {
  readonly name = 'PluginHookFailure';
}

export interface GuardFailure {
  plugin: string;
  message: string;
  /** What the plugin demands for this guard. */
  demand?: PluginGuardFailure;
}

export type GuardFailureRule = (failure: GuardFailure) => PreToolUseHookOutput;

const STRICTNESS: Readonly<Record<PluginGuardFailure, number>> = { allow: 0, ask: 1, deny: 2 };

/** The operator's rule for a failed guard, tightened by what the plugin demands. */
export function createGuardFailureRule({
  onGuardFailure = DEFAULT_PLUGIN_GUARD_FAILURE,
  canAsk,
}: {
  onGuardFailure?: PluginGuardFailure;
  canAsk: boolean;
}): GuardFailureRule {
  return ({ plugin, message, demand = onGuardFailure }) => {
    const rule = STRICTNESS[demand] > STRICTNESS[onGuardFailure] ? demand : onGuardFailure;
    if (rule === 'allow') {
      return {};
    }
    if (rule === 'ask' && canAsk) {
      return { decision: 'ask', reason: HOOK_FAILURE_APPROVAL_REASON };
    }
    return { decision: 'deny', reason: `A guard of the plugin "${plugin}" ${message}` };
  };
}

import type { HookCallback, HookRegistry } from '@librechat/agents';

/** A call that did not run, as an API response lists it: never with its arguments. */
export interface RefusedCall {
  call_id: string;
  name: string;
  /** `denied`: a rule forbids the call, so no approval would let it run. */
  reason: 'approval_required' | 'denied';
}

export interface CallRefusals {
  /** Called once, when every rule of the run is registered. */
  apply(registry: HookRegistry): void;
  list(): RefusedCall[];
}

/**
 * Words the refusal of each call that needs an approval, in a run whose caller waits for the
 * answer, and keeps a list of the calls that did not run.
 *
 * A rule that asks still asks here. The SDK puts that above a rule that allows the call and below
 * one that forbids it, which keeps its own reason, and blocks it in a run that cannot pause.
 */
export function createCallRefusals({
  canWaitInBackground,
}: {
  /** Whether the caller could have the same call approved in a background response. */
  canWaitInBackground: boolean;
}): CallRefusals {
  const refused: RefusedCall[] = [];
  const explanation = [
    'needs approval, and this request cannot wait for one, so it did not run. Go on without it.',
    ...(canWaitInBackground
      ? ['The Responses API with `background: true` can wait for approval.']
      : []),
  ].join(' ');

  const explain =
    (hook: HookCallback<'PreToolUse'>): HookCallback<'PreToolUse'> =>
    async (input, signal) => {
      const output = await hook(input, signal);
      if (output?.decision !== 'ask') return output;
      return { ...output, reason: `${input.toolName} ${explanation}` };
    };
  const record: HookCallback<'PermissionDenied'> = ({ toolUseId, toolName, reason }) => {
    refused.push({
      call_id: toolUseId,
      name: toolName,
      reason: reason.endsWith(explanation) ? 'approval_required' : 'denied',
    });
    return {};
  };

  return {
    apply(registry) {
      for (const matcher of registry.getMatchers('PreToolUse')) {
        registry.removeMatcher('PreToolUse', matcher);
        registry.register('PreToolUse', { ...matcher, hooks: matcher.hooks.map(explain) });
      }
      registry.register('PermissionDenied', { hooks: [record] });
    },
    list: () => refused,
  };
}

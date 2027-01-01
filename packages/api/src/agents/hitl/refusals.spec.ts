import { executeHooks } from '@librechat/agents';
import type { HookCallback, PreToolUseHookOutput } from '@librechat/agents';
import type { TToolApprovalPolicy } from 'librechat-data-provider';
import { createCallRefusals } from './refusals';
import { buildHITLRunWiring } from './runtime';

const TEXT =
  'bash_tool needs approval, and this request cannot wait for one, so it did not run. ' +
  'Go on without it.';
const WAITS = ' The Responses API with `background: true` can wait for approval.';

type Rule = HookCallback<'PreToolUse'>;
const says =
  (output: PreToolUseHookOutput): Rule =>
  () =>
    output;

async function decide(
  rules: Rule[],
  {
    policy = { enabled: true, mode: 'bypass' },
    canWaitInBackground = true,
    timeoutMs,
  }: { policy?: TToolApprovalPolicy; canWaitInBackground?: boolean; timeoutMs?: number } = {},
) {
  const wiring = buildHITLRunWiring(
    policy,
    {},
    [],
    rules.map((hook) => ({ hook, timeoutMs })),
  );
  if (!wiring) throw new Error('The policy is off');
  const refusals = createCallRefusals({ canWaitInBackground });
  refusals.apply(wiring.hooks);
  const call = {
    runId: 'run',
    toolName: 'bash_tool',
    toolInput: { command: 'ls' },
    toolUseId: 'call_1',
    executingAgentId: 'agent',
  };
  const { decision, reason = '' } = await executeHooks({
    registry: wiring.hooks,
    input: { ...call, hook_event_name: 'PreToolUse' },
    matchQuery: 'bash_tool',
  });
  /** What the SDK does in a run that cannot pause; `code.integration.spec.ts` runs it. */
  if (decision !== 'allow') {
    await executeHooks({
      registry: wiring.hooks,
      input: { ...call, hook_event_name: 'PermissionDenied', reason },
      matchQuery: 'bash_tool',
    });
  }
  return { decision, reason, listed: refusals.list() };
}

const allow = says({ decision: 'allow' });
const ask = says({ decision: 'ask', reason: 'Look at this' });
const deny = says({ decision: 'deny', reason: 'Never here' });
const listed = (reason: string) => [{ call_id: 'call_1', name: 'bash_tool', reason }];

describe('createCallRefusals', () => {
  it.each([
    ['after', [ask, allow]],
    ['before', [allow, ask]],
  ])(
    'refuses a call that needs an approval, with a rule %s it that allows it',
    async (_, rules) => {
      expect(await decide(rules)).toEqual({
        decision: 'ask',
        reason: TEXT + WAITS,
        listed: listed('approval_required'),
      });
    },
  );

  it.each([
    ['after', [ask, deny]],
    ['before', [deny, ask]],
  ])('leaves the reason to a rule %s it that forbids the call', async (_, rules) => {
    expect(await decide(rules)).toEqual({
      decision: 'deny',
      reason: 'Never here',
      listed: listed('denied'),
    });
  });

  it('names no way to wait where there is none', async () => {
    expect((await decide([ask], { canWaitInBackground: false })).reason).toBe(TEXT);
  });

  it('refuses a call that only the policy of the endpoint asks about', async () => {
    const { decision, reason } = await decide([], {
      policy: { enabled: true, mode: 'default', reason: 'Review {tool}' },
    });
    expect([decision, reason]).toEqual(['ask', TEXT + WAITS]);
  });

  it.each<[string, Rule]>([
    [
      'throws',
      () => {
        throw new Error('broken');
      },
    ],
    ['runs out of time', () => new Promise(() => {})],
  ])('refuses a call whose rule %s, with another that allows it', async (_, broken) => {
    expect(await decide([allow, broken], { timeoutMs: 1_000 })).toEqual({
      decision: 'ask',
      reason: TEXT + WAITS,
      listed: listed('approval_required'),
    });
  });

  it('leaves a call alone that every rule lets pass', async () => {
    expect(await decide([allow])).toEqual({ decision: 'allow', reason: '', listed: [] });
  });
});

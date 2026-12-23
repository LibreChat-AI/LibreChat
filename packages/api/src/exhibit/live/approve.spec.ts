import { AppService } from '@librechat/data-schemas';
import { agentsEndpointSchema } from 'librechat-data-provider';
import type { PreToolUseHookOutput } from '@librechat/agents';
import type { AppConfig } from '@librechat/data-schemas';
import { clearToolApprovalHooks, registerToolApprovalHook } from '~/agents/hitl/hooks';
import { setPluginHookSource } from '~/agents/hooks/source';
import { approveTool } from './approve';

const user = { id: 'viewer', role: 'USER', idOnTheSource: null };
let base: AppConfig;

beforeAll(async () => {
  base = await AppService({ config: {} });
});

afterEach(() => {
  clearToolApprovalHooks();
  setPluginHookSource(undefined);
});

const approve = (toolApproval?: Record<string, unknown>, tool = 'run', server = 'My Warehouse') => {
  const agents =
    toolApproval &&
    agentsEndpointSchema.parse({ toolApproval: { enabled: true, ...toolApproval } });
  const config = agents ? { ...base, endpoints: { ...base.endpoints, agents } } : base;
  const { signal } = new AbortController();
  return approveTool({ user, config }, { server, tool, args: { limit: 1 } }, signal);
};

const addPluginHook = (answer: () => Promise<PreToolUseHookOutput>) =>
  setPluginHookSource({
    hasHooks: () => true,
    register: ({ registry }) => {
      registry.register('PreToolUse', { hooks: [answer] });
      return 1;
    },
  });

describe('approveTool', () => {
  it('lets a tool run where nobody has made rules, or has switched them off', async () => {
    expect(await approve()).toBe(true);
    expect(await approve({ enabled: false, deny: ['*'] })).toBe(true);
  });

  it.each([
    ['allows by mode', { mode: 'bypass' }, true],
    ['allows by rule', { mode: 'default', allow: ['run_mcp_*'] }, true],
    ['asks by mode', { mode: 'default' }, false],
    ['asks by rule', { mode: 'bypass', ask: ['run_mcp_*'] }, false],
    ['denies by mode', { mode: 'dontAsk' }, false],
    ['denies by rule', { mode: 'bypass', deny: ['run_mcp_*'] }, false],
  ])('answers %s', async (_what, policy, expected) => {
    expect(await approve(policy)).toBe(expected);
  });

  it.each([['warehouse_run_mcp_warehouse'], ['run_mcp_warehouse']])(
    'knows a tool by both of its names: %s',
    async (name) => {
      const deny = { mode: 'bypass', deny: [name] };
      expect(await approve(deny, 'warehouse_run', 'warehouse')).toBe(false);
    },
  );

  it('asks the hooks beside the policy, with what the call would send', async () => {
    const hook = jest.fn(async () => ({ decision: 'deny' as const }));
    registerToolApprovalHook(() => hook);
    expect(await approve({ mode: 'bypass' })).toBe(false);
    expect(hook).toHaveBeenCalledWith(
      expect.objectContaining({ toolInput: { limit: 1 } }),
      expect.anything(),
    );
  });

  it.each<[string, () => Promise<PreToolUseHookOutput>, boolean]>([
    ['says nothing', async () => ({}), true],
    ['denies', async () => ({ decision: 'deny' }), false],
    ['asks', async () => ({ decision: 'ask' }), false],
    [
      'changes the arguments',
      async () => ({ decision: 'allow', updatedInput: { limit: 2 } }),
      false,
    ],
    [
      'fails',
      async () => {
        throw new Error('broken');
      },
      false,
    ],
  ])('follows a plugin that %s, also where there is no policy', async (_what, hook, expected) => {
    addPluginHook(hook);
    expect(await approve()).toBe(expected);
    expect(await approve({ mode: 'bypass' })).toBe(expected);
  });
});

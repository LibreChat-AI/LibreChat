import { AppService } from '@librechat/data-schemas';
import { agentsEndpointSchema } from 'librechat-data-provider';
import type { PreToolUseHookInput, PreToolUseHookOutput } from '@librechat/agents';
import type { AppConfig } from '@librechat/data-schemas';
import { clearToolApprovalHooks, registerToolApprovalHook } from '~/agents/hitl/hooks';
import { checkTool, approveTool, checkProgram } from './approve';
import { setPluginHookSource } from '~/agents/hooks/source';

const user = { id: 'viewer', role: 'USER', idOnTheSource: null };
let base: AppConfig;

beforeAll(async () => {
  base = await AppService({ config: {} });
});

afterEach(() => {
  clearToolApprovalHooks();
  setPluginHookSource(undefined);
});

const ask = <T>(
  rules: (...call: Parameters<typeof checkTool>) => Promise<T>,
  toolApproval?: Record<string, unknown>,
  tool = 'run',
  server = 'My Warehouse',
): Promise<T> => {
  const agents =
    toolApproval &&
    agentsEndpointSchema.parse({ toolApproval: { enabled: true, ...toolApproval } });
  const config = agents ? { ...base, endpoints: { ...base.endpoints, agents } } : base;
  const { signal } = new AbortController();
  return rules({ user, config }, { server, tool, args: { limit: 1 } }, signal);
};
const approve = (toolApproval?: Record<string, unknown>, tool?: string, server?: string) =>
  ask(approveTool, toolApproval, tool, server);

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

  it('grants a prefixed tool only with its own allow rule', async () => {
    const short = { mode: 'dontAsk', allow: ['run_mcp_warehouse'] };
    expect(await approve(short, 'run', 'warehouse')).toBe(true);
    expect(await approve(short, 'warehouse_run', 'warehouse')).toBe(false);
    const exact = { mode: 'dontAsk', allow: ['warehouse_run_mcp_warehouse'] };
    expect(await approve(exact, 'warehouse_run', 'warehouse')).toBe(true);
  });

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

describe('checkTool', () => {
  it.each([
    ['allows', { mode: 'default', allow: ['run_mcp_*'] }, 'allow'],
    ['asks', { mode: 'default' }, 'ask'],
    ['denies', { mode: 'default', deny: ['run_mcp_*'] }, 'deny'],
  ])('tells apart a policy that %s', async (_what, policy, expected) => {
    expect(await ask(checkTool, policy)).toBe(expected);
  });

  it('takes the strictest answer to the names of a tool', async () => {
    const policy = { mode: 'default', deny: ['warehouse_run_mcp_warehouse'] };
    expect(await ask(checkTool, policy, 'warehouse_run', 'warehouse')).toBe('deny');
  });

  it.each<[string, () => Promise<PreToolUseHookOutput>]>([
    ['changes the arguments', async () => ({ updatedInput: { limit: 2 } })],
    ['fails', () => Promise.reject(new Error('broken'))],
  ])('denies a tool when a plugin %s', async (_what, hook) => {
    addPluginHook(hook);
    expect(await ask(checkTool)).toBe('deny');
    expect(await ask(checkTool, { mode: 'bypass' })).toBe('deny');
  });

  it.each<[string, () => Promise<PreToolUseHookOutput>, string]>([
    ['fails', () => Promise.reject(new Error('broken')), 'deny'],
    ['asks', async () => ({ decision: 'ask', reason: 'Check the amount.' }), 'ask'],
  ])('answers for a hook beside the policy that %s', async (_what, hook, expected) => {
    registerToolApprovalHook(() => hook);
    expect(await ask(checkTool, { mode: 'bypass' })).toBe(expected);
    /** The policy asks first here, and its reason is the one that is kept. */
    expect(await ask(checkTool, { mode: 'default' })).toBe(expected);
  });

  it('tells plugins that nobody can answer their question', async () => {
    const register = jest.fn(() => 0);
    setPluginHookSource({ hasHooks: () => true, register });
    await ask(checkTool);
    expect(register).toHaveBeenCalledWith(expect.objectContaining({ askDecisionSupported: false }));
  });

  it('tells portable hooks what a call does, as a chat would', async () => {
    const profiles: unknown[] = [];
    setPluginHookSource({
      hasHooks: () => true,
      register: ({ registry, profiler }) => {
        const hook = async ({ toolName, toolInput }: PreToolUseHookInput) => {
          profiles.push(profiler?.pending({ toolName, toolInput }));
          return {};
        };
        registry.register('PreToolUse', { hooks: [hook] });
        return 1;
      },
    });
    await ask(checkTool);
    expect(profiles).toEqual([{ name: 'mcp', input: { name: 'run', arguments: { limit: 1 } } }]);

    const program = async (lang: string) => {
      profiles.length = 0;
      const { signal } = new AbortController();
      await checkProgram({ user, config: base }, { lang, code: 'ls' }, signal);
      return profiles;
    };
    const shell = { name: 'shell', input: { command: 'ls' } };
    expect(await program('bash')).toEqual([shell, shell]);
    expect(await program('py')).toEqual([undefined, undefined]);
  });
});

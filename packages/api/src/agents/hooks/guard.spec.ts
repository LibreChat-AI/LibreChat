import { logger } from '@librechat/data-schemas';
import { HookRegistry, executeHooks } from '@librechat/agents';
import { HOOK_FAILURE_APPROVAL_REASON, agentPluginsConfigSchema } from 'librechat-data-provider';
import type { PluginGuardFailure } from 'librechat-data-provider';
import type { PluginHookExecutor } from './runtime';
import type { GuardFailureRule } from './guard';
import { createGuardFailureRule, PluginHookFailure } from './guard';
import { registerPluginHooks } from './runtime';

const failure = { plugin: 'release-guard', message: 'exited with status 1' };
const asked = { decision: 'ask', reason: HOOK_FAILURE_APPROVAL_REASON, failed: true };
const refused = {
  decision: 'deny',
  reason: 'A guard of the plugin "release-guard" exited with status 1',
};

const executor = (
  execute: PluginHookExecutor['execute'],
  capabilities: Partial<PluginHookExecutor['capabilities']> = {},
): PluginHookExecutor => ({
  capabilities: {
    handlerTypes: new Set(['command']),
    translateMatcher: ({ matcher }) => matcher,
    ...capabilities,
  },
  execute,
});

/** Runs one guard for one call and gives what the run would act on. */
async function judge(
  run: PluginHookExecutor,
  handler: { timeout?: number; if?: string; onFailure?: PluginGuardFailure } = {},
  onGuardFailure: GuardFailureRule | undefined = createGuardFailureRule({ canAsk: true }),
) {
  const registry = new HookRegistry();
  registerPluginHooks({
    pluginId: 'release-guard',
    registry,
    executor: run,
    onGuardFailure,
    document: {
      hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'guard', ...handler }] }] },
    },
  });
  return executeHooks({
    registry,
    input: {
      hook_event_name: 'PreToolUse',
      runId: 'run-1',
      toolName: 'deploy',
      toolInput: {},
      toolUseId: 'call-1',
    },
  });
}

describe('createGuardFailureRule', () => {
  it('asks by default, also when librechat.yaml says nothing about it', () => {
    expect(agentPluginsConfigSchema.parse({}).onGuardFailure).toBe('ask');
    expect(createGuardFailureRule({ canAsk: true })(failure)).toEqual(asked);
  });

  it('refuses where nobody can be asked', () => {
    expect(createGuardFailureRule({ canAsk: false })(failure)).toEqual(refused);
  });

  it.each<[PluginGuardFailure, PluginGuardFailure | undefined, object]>([
    ['allow', undefined, {}],
    ['allow', 'allow', {}],
    ['allow', 'ask', asked],
    ['allow', 'deny', refused],
    ['ask', 'allow', asked],
    ['ask', 'deny', refused],
    ['deny', undefined, refused],
    ['deny', 'allow', refused],
    ['deny', 'ask', refused],
  ])('with the setting %s and a plugin that demands %s', (onGuardFailure, demand, expected) => {
    const rule = createGuardFailureRule({ onGuardFailure, canAsk: true });
    expect(rule({ ...failure, demand })).toEqual(expected);
  });
});

describe('a guard that fails', () => {
  afterEach(() => jest.restoreAllMocks());

  it('asks when the guard gave no answer, and says why in the log', async () => {
    const warn = jest.spyOn(logger, 'warn').mockImplementation();
    const result = await judge(
      executor(() => {
        throw new PluginHookFailure('exited with status 1');
      }),
    );
    expect(result).toMatchObject(asked);
    expect(warn).toHaveBeenCalledWith(
      '[pluginHooks] release-guard PreToolUse: hook exited with status 1',
    );
  });

  it('keeps the text of an unexpected error out of the log and the answer', async () => {
    const warn = jest.spyOn(logger, 'warn').mockImplementation();
    const result = await judge(
      executor(() => Promise.reject(new Error('token=secret'))),
      { onFailure: 'deny' },
    );
    expect(result).toMatchObject({ decision: 'deny' });
    expect(JSON.stringify([result, warn.mock.calls])).not.toContain('secret');
  });

  it('asks when the guard takes too long, and ends it', async () => {
    let ended = false;
    const result = await judge(
      executor(
        (_request, signal) =>
          new Promise((resolve) => {
            signal.addEventListener('abort', () => {
              ended = true;
              resolve({});
            });
          }),
      ),
      { timeout: 1 },
    );
    expect(result).toMatchObject(asked);
    expect(ended).toBe(true);
  });

  it('asks when the condition of the guard cannot be evaluated', async () => {
    const execute = jest.fn(() => ({}));
    const matchCondition = () => {
      throw new Error('unreadable');
    };
    expect(await judge(executor(execute, { matchCondition }), { if: 'Bash(' })).toMatchObject(
      asked,
    );
    expect(execute).not.toHaveBeenCalled();
  });

  it('refuses when the caller names no rule', async () => {
    const registry = new HookRegistry();
    registerPluginHooks({
      pluginId: 'release-guard',
      registry,
      executor: executor(() => Promise.reject(new PluginHookFailure('exited with status 1'))),
      document: { hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'guard' }] }] } },
    });
    const [matcher] = registry.getMatchers('PreToolUse');
    const input = {
      hook_event_name: 'PreToolUse' as const,
      runId: 'run-1',
      toolName: 'deploy',
      toolInput: {},
      toolUseId: 'call-1',
    };
    await expect(matcher.hooks[0](input, new AbortController().signal)).resolves.toEqual(refused);
  });

  it('changes nothing for a hook that only observes', async () => {
    const registry = new HookRegistry();
    registerPluginHooks({
      pluginId: 'release-guard',
      registry,
      executor: executor(() => Promise.reject(new PluginHookFailure('exited with status 1'))),
      onGuardFailure: createGuardFailureRule({ onGuardFailure: 'deny', canAsk: false }),
      document: { hooks: { PostToolUse: [{ hooks: [{ type: 'command', command: 'note' }] }] } },
    });
    const result = await executeHooks({
      registry,
      input: {
        hook_event_name: 'PostToolUse',
        runId: 'run-1',
        toolName: 'deploy',
        toolInput: {},
        toolOutput: 'done',
        toolUseId: 'call-1',
      },
    });
    expect(result.decision).toBeUndefined();
    expect(result.errors).toEqual([]);
  });
});

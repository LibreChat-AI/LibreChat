import fs from 'fs';
import os from 'os';
import path from 'path';
import childProcess from 'node:child_process';
import { logger } from '@librechat/data-schemas';
import { HookRegistry, executeHooks } from '@librechat/agents';
import { AIMessage, ToolMessage } from '@librechat/agents/langchain/messages';
import {
  getDeploymentPluginHookCapabilities,
  registerDeploymentPluginHooks,
  hasDeploymentPluginHooks,
  hasDeploymentPluginToolApprovalHooks,
} from './runtime';
import { getDeploymentPluginMcpServers, initializeDeploymentPlugins } from './deployment';
import { getPluginHookSource, setPluginHookSource } from '~/agents/hooks';
import { pluginSchemaId } from './constants';

let base: string;
let pluginsDir: string;
let dataDir: string;

/** A program that denies with `reason` when `check` holds for the payload `p` it reads. */
const guard = (reason: string, check: string) => `let data = '';
process.stdin.on('data', (chunk) => { data += chunk; }).on('end', () => {
  const p = JSON.parse(data);
  console.log(JSON.stringify(${check} ? { decision: 'deny', reason: ${reason} } : {}));
});`;

/** The programs behind the hooks, written into every plugin. */
const SCRIPTS = {
  guard: guard(`'guarded'`, 'true'),
  alias: guard(
    `'alias-guarded'`,
    `p.tool_name === 'Write' && p.tool_input.file_path === '/workspace/report.md' && p.tool_input.path === undefined`,
  ),
  native: guard(
    `'native-guarded'`,
    `p.tool_name === 'create_file' && p.tool_input.path === '/workspace/native.md' && p.tool_input.file_path === undefined`,
  ),
  mixed: guard(
    `'mixed-native'`,
    `p.tool_name === 'create_file' && p.tool_input.path === '/workspace/mixed.md' && p.tool_input.file_path === undefined`,
  ),
  wildcard: guard(
    `'wildcard-guarded'`,
    `p.tool_name === 'Write' && p.tool_input.file_path === '/workspace/wild.md' && p.tool_input.path === undefined`,
  ),
  told: guard(`p.tool_name + '|' + (p.tool_input.command ?? '')`, 'true'),
  cwd: guard(`p.cwd + '|' + process.cwd()`, 'true'),
  log: `const [, , file, line] = process.argv;
require('fs').appendFileSync(require('path').join(process.env.PLUGIN_DATA, file), line + '\\n');`,
};

/** Runs a program with a command that Bash and PowerShell read the same way. */
function run(script: keyof typeof SCRIPTS, ...args: string[]) {
  const command = [`node "\${PLUGIN_ROOT}/${script}.cjs"`, ...args].join(' ');
  return { type: 'command', command, commandWindows: command };
}

const HOOKS_DOCUMENT = {
  hooks: {
    PreToolUse: [
      {
        matcher: '^write_file$',
        hooks: [run('guard')],
      },
      {
        matcher: '^(Write|Edit)$',
        hooks: [run('alias')],
      },
    ],
    SessionStart: [
      {
        hooks: [run('log', 'starts.log', 'started'), run('log', 'starts.log', 'sibling')],
      },
    ],
  },
};

async function writePlugin(
  name: string,
  document: object = HOOKS_DOCUMENT,
  mcpServers?: object,
): Promise<void> {
  const root = path.join(pluginsDir, name);
  await fs.promises.mkdir(path.join(root, 'ai.librechat', 'hooks'), { recursive: true });
  for (const [script, source] of Object.entries(SCRIPTS)) {
    await fs.promises.writeFile(path.join(root, `${script}.cjs`), source);
  }
  await fs.promises.writeFile(
    path.join(root, 'plugin.json'),
    JSON.stringify({ $schema: pluginSchemaId('plugin', '1.0.0'), name }),
  );
  if (mcpServers) {
    await fs.promises.writeFile(
      path.join(root, 'mcp.json'),
      JSON.stringify({ $schema: pluginSchemaId('mcp', '1.0.0'), mcpServers }),
    );
  }
  await fs.promises.writeFile(
    path.join(root, 'ai.librechat', 'hooks', 'hooks.json'),
    JSON.stringify(document),
  );
}

/** What a guard with this matcher is told about a call, or `undefined` when it is not asked. */
async function askGuard(toolName: string, toolInput: Record<string, unknown> = {}) {
  const registry = new HookRegistry();
  registerDeploymentPluginHooks({ registry, context: { sessionId: 'conversation-names' } });
  const { reason } = await executeHooks({
    registry,
    matchQuery: toolName,
    input: { hook_event_name: 'PreToolUse', runId: 'run-1', toolName, toolInput, toolUseId: 't' },
  });
  expect(hasDeploymentPluginToolApprovalHooks([toolName])).toBe(reason !== undefined);
  return reason;
}

const guardOf = (matcher?: string) => ({
  hooks: { PreToolUse: [{ ...(matcher && { matcher }), hooks: [run('told')] }] },
});

async function initialize(): Promise<void> {
  await initializeDeploymentPlugins({
    projectRoot: base,
    env: {
      DEPLOYMENT_PLUGINS_DIR: pluginsDir,
      DEPLOYMENT_PLUGIN_DATA_DIR: dataDir,
    },
    hookCapabilities: getDeploymentPluginHookCapabilities({ DEPLOYMENT_PLUGIN_HOOKS: 'true' }),
  });
}

async function fireRunStart(sessionId: string, sessionStartSource?: string): Promise<void> {
  const registry = new HookRegistry();
  registerDeploymentPluginHooks({ registry, context: { sessionId, sessionStartSource } });
  await executeHooks({
    registry,
    input: { hook_event_name: 'RunStart', runId: `run-${Math.random()}`, messages: [] },
  });
}

beforeEach(async () => {
  base = await fs.promises.realpath(
    await fs.promises.mkdtemp(path.join(os.tmpdir(), 'lc-plugin-runtime-')),
  );
  pluginsDir = path.join(base, 'plugin');
  dataDir = path.join(base, 'data');
  await fs.promises.mkdir(pluginsDir, { recursive: true });
});

afterEach(async () => {
  await fs.promises.rm(base, { recursive: true, force: true });
  /** Unconfigured missing directories reset the module registry to empty. */
  await initializeDeploymentPlugins({ projectRoot: base, env: {} });
});

describe('getDeploymentPluginHookCapabilities', () => {
  it('logs a startup error for a missing shell but keeps guards executable', () => {
    const error = jest.spyOn(logger, 'error');
    const capabilities = getDeploymentPluginHookCapabilities({
      DEPLOYMENT_PLUGIN_HOOKS: 'true',
      PATH: dataDir,
    });
    expect(capabilities?.handlerTypes.has('command')).toBe(true);
    expect(error).toHaveBeenCalledWith(
      expect.stringMatching(/DEPLOYMENT_PLUGIN_HOOKS is enabled:.*could not start/),
    );
  });

  it('does not report a missing shell when hooks are disabled', () => {
    const error = jest.spyOn(logger, 'error');
    expect(
      getDeploymentPluginHookCapabilities({ DEPLOYMENT_PLUGIN_HOOKS: 'false', PATH: dataDir }),
    ).toBeUndefined();
    expect(error).not.toHaveBeenCalled();
  });

  it('returns undefined unless DEPLOYMENT_PLUGIN_HOOKS is enabled', () => {
    expect(getDeploymentPluginHookCapabilities({})).toBeUndefined();
    expect(
      getDeploymentPluginHookCapabilities({ DEPLOYMENT_PLUGIN_HOOKS: 'false' }),
    ).toBeUndefined();
    expect(
      getDeploymentPluginHookCapabilities({ DEPLOYMENT_PLUGIN_HOOKS: 'true' })?.handlerTypes.has(
        'command',
      ),
    ).toBe(true);
  });
});

describe('registerDeploymentPluginHooks', () => {
  it('registers nothing when plugins loaded without hook capabilities', async () => {
    await writePlugin('inert');
    await initializeDeploymentPlugins({
      projectRoot: base,
      env: { DEPLOYMENT_PLUGINS_DIR: pluginsDir, DEPLOYMENT_PLUGIN_DATA_DIR: dataDir },
    });
    expect(hasDeploymentPluginHooks()).toBe(false);
    const registry = new HookRegistry();
    expect(registerDeploymentPluginHooks({ registry })).toBe(0);
  });

  it('executes a plugin command hook end-to-end through a run hook registry', async () => {
    await writePlugin('guard');
    await initialize();
    expect(hasDeploymentPluginHooks()).toBe(true);

    const registry = new HookRegistry();
    const registered = registerDeploymentPluginHooks({
      registry,
      context: { sessionId: 'conversation-1' },
    });
    expect(registered).toBe(4);

    const result = await executeHooks({
      registry,
      matchQuery: 'write_file',
      input: {
        hook_event_name: 'PreToolUse',
        runId: 'run-1',
        toolName: 'write_file',
        toolInput: { path: '/etc/passwd' },
        toolUseId: 'tool-1',
      },
    });
    expect(result).toEqual(expect.objectContaining({ decision: 'deny', reason: 'guarded' }));

    const unmatched = await executeHooks({
      registry,
      matchQuery: 'read_file',
      input: {
        hook_event_name: 'PreToolUse',
        runId: 'run-1',
        toolName: 'read_file',
        toolInput: {},
        toolUseId: 'tool-2',
      },
    });
    expect(unmatched.decision).toBeUndefined();
  });

  it('denies through the hook registry when the command shell cannot spawn', async () => {
    await writePlugin('guard', {
      hooks: {
        PreToolUse: [
          {
            matcher: '^write_file$',
            hooks: [{ type: 'command', command: 'exit 0', commandWindows: 'exit 0' }],
          },
        ],
      },
    });
    await initialize();
    const registry = new HookRegistry();
    const registered = registerDeploymentPluginHooks({
      registry,
      context: { sessionId: 'missing-shell' },
    });
    expect(registered).toBe(1);

    // Let Node emit a real spawn error without relying on shell discovery.
    const { spawn } = childProcess;
    const start = jest
      .spyOn(childProcess, 'spawn')
      .mockImplementationOnce((_file, args, options) =>
        spawn(path.join(base, 'missing-shell.exe'), args, options),
      );

    const result = await executeHooks({
      registry,
      matchQuery: 'write_file',
      input: {
        hook_event_name: 'PreToolUse',
        runId: 'run-1',
        toolName: 'write_file',
        toolInput: { path: '/etc/passwd' },
        toolUseId: 'tool-1',
      },
    });
    expect(start).toHaveBeenCalledWith(
      process.platform === 'win32' ? 'powershell.exe' : 'bash',
      expect.any(Array),
      expect.any(Object),
    );
    expect(result).toEqual(
      expect.objectContaining({ decision: 'deny', reason: 'Plugin hook command could not start' }),
    );
  });

  it('fires Claude-alias matchers against runtime tool names with plugin-namespace payloads', async () => {
    await writePlugin('alias');
    await initialize();

    const registry = new HookRegistry();
    registerDeploymentPluginHooks({ registry, context: { sessionId: 'conversation-alias' } });

    const result = await executeHooks({
      registry,
      matchQuery: 'create_file',
      input: {
        hook_event_name: 'PreToolUse',
        runId: 'run-1',
        toolName: 'create_file',
        toolInput: { path: '/workspace/report.md' },
        toolUseId: 'tool-1',
      },
    });
    expect(result).toEqual(expect.objectContaining({ decision: 'deny', reason: 'alias-guarded' }));
  });

  it.each([
    ['mcp__github__.*', 'create_issue_mcp_github', 'mcp__github__create_issue|'],
    ['mcp__github__create_issue', 'create_issue_mcp_github', 'mcp__github__create_issue|'],
    ['mcp__.*__create.*', 'create_issue_mcp_github', 'mcp__github__create_issue|'],
    ['Write|mcp__my_server__run', 'run_mcp_my.server', 'mcp__my_server__run|'],
    ['mcp__b_mcp_c__a', 'a_mcp_b_mcp_c', 'mcp__b_mcp_c__a|'],
    ['mcp__github__.*', 'create_issue_mcp_gitlab', undefined],
    ['mcp__github__.*', 'mcp__github__create_issue', 'mcp__github__create_issue|'],
    ['.*_mcp_github', 'create_issue_mcp_github', 'create_issue_mcp_github|'],
    [undefined, 'create_issue_mcp_github', 'create_issue_mcp_github|'],
  ])('asks a guard of %s about the tool %s', async (matcher, toolName, told) => {
    await writePlugin('names', guardOf(matcher));
    await initialize();
    expect(await askGuard(toolName)).toBe(told);
  });

  it('lets hooks name the servers of plugins by plugin, and their own as declared', async () => {
    const server = { type: 'streamable-http', url: 'https://example.com/mcp' };
    await writePlugin('first', guardOf('mcp__plugin_second_tracker__.*'), { tracker: server });
    await writePlugin('second', guardOf('mcp__tracker__.*'), { tracker: server });
    await initialize();
    const [own, renamed] = Object.keys(getDeploymentPluginMcpServers());
    expect(own).toBe('tracker');
    expect(renamed).not.toBe('tracker');

    /** The guard of `second` also covers the server that is called `tracker` in LibreChat. */
    expect(await askGuard(`close_mcp_${own}`)).toBe('mcp__tracker__close|');
    expect(await askGuard(`close_mcp_${renamed}`)).toMatch(
      /mcp__(plugin_second_tracker|tracker)__close/,
    );
    expect(registerDeploymentPluginHooks({ registry: new HookRegistry() })).toBe(2);
  });

  it.each([
    ['Bash', 'bash_tool', { command: 'ls' }, 'Bash|ls'],
    ['Bash', 'execute_code', { lang: 'py', code: 'print(1)' }, 'Bash|print(1)'],
    ['Bash', 'run_tools_with_bash', { code: 'ls' }, 'Bash|ls'],
    ['Bash', 'run_tools_with_code', { code: 'print(1)' }, 'Bash|print(1)'],
    ['^(Bash|Write)$', 'run_tools_with_bash', { code: 'ls' }, 'Bash|ls'],
    ['Bash|execute_code', 'execute_code', { code: 'print(1)' }, 'execute_code|'],
    ['execute_code', 'execute_code', { code: 'print(1)' }, 'execute_code|'],
    [undefined, 'execute_code', { code: 'print(1)' }, 'execute_code|'],
    [undefined, 'bash_tool', { command: 'ls' }, 'Bash|ls'],
    ['Bash', 'read_file', { path: 'a' }, undefined],
  ])('asks a guard of %s about %s', async (matcher, toolName, toolInput, told) => {
    await writePlugin('commands', guardOf(matcher));
    await initialize();
    expect(await askGuard(toolName, toolInput)).toBe(told);
  });

  it('keeps native payloads for matchers authored in the runtime namespace', async () => {
    await writePlugin('native', {
      hooks: {
        PreToolUse: [
          {
            matcher: '^create_file$',
            hooks: [run('native')],
          },
        ],
      },
    });
    await initialize();

    const registry = new HookRegistry();
    registerDeploymentPluginHooks({ registry, context: { sessionId: 'conversation-native' } });

    const result = await executeHooks({
      registry,
      matchQuery: 'create_file',
      input: {
        hook_event_name: 'PreToolUse',
        runId: 'run-1',
        toolName: 'create_file',
        toolInput: { path: '/workspace/native.md' },
        toolUseId: 'tool-1',
      },
    });
    expect(result).toEqual(expect.objectContaining({ decision: 'deny', reason: 'native-guarded' }));
  });

  it('keeps native payloads for the native alternative of a mixed-namespace matcher', async () => {
    await writePlugin('mixed', {
      hooks: {
        PreToolUse: [
          {
            matcher: 'Bash|create_file',
            hooks: [run('mixed')],
          },
        ],
      },
    });
    await initialize();

    const registry = new HookRegistry();
    registerDeploymentPluginHooks({ registry, context: { sessionId: 'conversation-mixed' } });

    const result = await executeHooks({
      registry,
      matchQuery: 'create_file',
      input: {
        hook_event_name: 'PreToolUse',
        runId: 'run-1',
        toolName: 'create_file',
        toolInput: { path: '/workspace/mixed.md' },
        toolUseId: 'tool-1',
      },
    });
    expect(result).toEqual(expect.objectContaining({ decision: 'deny', reason: 'mixed-native' }));
  });

  it('lets an overlapping once declaration fire after its sibling is spent', async () => {
    const onceHandler = { ...run('log', 'overlap.log', 'fired'), once: true };
    await writePlugin('overlap', {
      hooks: {
        PreToolUse: [
          { matcher: 'write_file|read_file', hooks: [onceHandler] },
          { matcher: '^read_file$', hooks: [onceHandler] },
        ],
      },
    });
    await initialize();

    const firePreToolUse = async (toolName: string) => {
      const registry = new HookRegistry();
      registerDeploymentPluginHooks({ registry, context: { sessionId: 'conversation-overlap' } });
      await executeHooks({
        registry,
        matchQuery: toolName,
        input: {
          hook_event_name: 'PreToolUse',
          runId: `run-${Math.random()}`,
          toolName,
          toolInput: {},
          toolUseId: 'tool-1',
        },
      });
    };

    /** Spends the broad declaration's once key. */
    await firePreToolUse('write_file');
    /**
     * The spent broad declaration must not claim the per-input dedup slot,
     * or the narrow declaration's independent once-key would never fire.
     */
    await firePreToolUse('read_file');
    await firePreToolUse('read_file');

    const log = await fs.promises.readFile(path.join(dataDir, 'overlap', 'overlap.log'), 'utf8');
    expect(log.trim().split('\n')).toHaveLength(2);
  });

  it('waits for the caller to answer a function call before running Stop hooks', async () => {
    await writePlugin('check', { hooks: { Stop: [{ hooks: [run('log', 'stops', 'own')] }] } });
    const root = path.join(pluginsDir, 'check');
    await fs.promises.writeFile(
      path.join(root, 'plugin.json'),
      JSON.stringify({ $schema: pluginSchemaId('plugin', '1.1.0'), name: 'check' }),
    );
    await fs.promises.writeFile(
      path.join(root, 'hooks.json'),
      JSON.stringify({
        $schema: pluginSchemaId('hooks', '1.1.0'),
        hooks: {
          Stop: [{ command: 'node', args: ['${PLUGIN_ROOT}/log.cjs', 'stops', 'portable'] }],
        },
      }),
    );
    await initialize();
    const registry = new HookRegistry();
    registerDeploymentPluginHooks({ registry, context: { clientToolNames: new Set(['weather']) } });
    const call = new AIMessage({
      content: '',
      tool_calls: [{ name: 'weather', id: 'one', args: {} }],
    });
    const stop = {
      hook_event_name: 'Stop',
      runId: 'run',
      stopHookActive: false,
      continuationCount: 0,
      continuationBudgetRemaining: 1,
    } as const;
    const log = path.join(dataDir, 'check', 'stops');
    await executeHooks({ registry, input: { ...stop, messages: [call] } });
    expect(fs.existsSync(log)).toBe(false);

    const result = new ToolMessage({ tool_call_id: 'one', content: 'sunny' });
    await executeHooks({
      registry,
      input: { ...stop, messages: [call, result, new AIMessage('Done')] },
    });
    expect(fs.readFileSync(log, 'utf8').trim().split('\n').sort()).toEqual(['own', 'portable']);
  });

  it('serves the run seam through the plugin hook source', async () => {
    await writePlugin('seam');
    await initialize();
    setPluginHookSource({
      hasHooks: hasDeploymentPluginHooks,
      register: registerDeploymentPluginHooks,
    });
    const source = getPluginHookSource();
    expect(source?.hasHooks()).toBe(true);
    expect(hasDeploymentPluginToolApprovalHooks()).toBe(true);
    expect(hasDeploymentPluginToolApprovalHooks(['unmatched_tool'])).toBe(false);
    expect(hasDeploymentPluginToolApprovalHooks(['write_file'])).toBe(true);
    const registry = new HookRegistry();
    expect(source?.register({ registry, context: { sessionId: 'conversation-seam' } })).toBe(4);
    setPluginHookSource(undefined);
    expect(getPluginHookSource()).toBeUndefined();
  });

  it('fires every SessionStart handler once per conversation and per lifecycle source', async () => {
    await writePlugin('session');
    await initialize();

    await fireRunStart('conversation-a');
    await fireRunStart('conversation-a');
    await fireRunStart('conversation-b');
    /** A startup firing must not suppress the conversation's resume rebuild. */
    await fireRunStart('conversation-a', 'resume');
    await fireRunStart('conversation-a', 'resume');

    const log = await fs.promises.readFile(path.join(dataDir, 'session', 'starts.log'), 'utf8');
    const lines = log.trim().split('\n').sort();
    expect(lines).toEqual(['sibling', 'sibling', 'sibling', 'started', 'started', 'started']);
  });

  it("reports the caller's working directory in hook payloads", async () => {
    await writePlugin('cwd', {
      hooks: {
        PreToolUse: [
          {
            matcher: '^write_file$',
            hooks: [run('cwd')],
          },
        ],
      },
    });
    await initialize();

    const registry = new HookRegistry();
    registerDeploymentPluginHooks({
      registry,
      context: { sessionId: 'conversation-cwd', cwd: '/workspace/session' },
    });

    const result = await executeHooks({
      registry,
      matchQuery: 'write_file',
      input: {
        hook_event_name: 'PreToolUse',
        runId: 'run-1',
        toolName: 'write_file',
        toolInput: {},
        toolUseId: 'tool-1',
      },
    });
    /** Payload carries the session cwd; the process still runs from the plugin root. */
    expect(result).toEqual(
      expect.objectContaining({
        reason: `/workspace/session|${path.join(pluginsDir, 'cwd')}`,
      }),
    );
  });

  it('presents Claude payloads to matcherless tool guards', async () => {
    await writePlugin('wildcard', {
      hooks: {
        PreToolUse: [
          {
            hooks: [run('wildcard')],
          },
        ],
      },
    });
    await initialize();

    const registry = new HookRegistry();
    registerDeploymentPluginHooks({ registry, context: { sessionId: 'conversation-wild' } });

    const result = await executeHooks({
      registry,
      matchQuery: 'create_file',
      input: {
        hook_event_name: 'PreToolUse',
        runId: 'run-1',
        toolName: 'create_file',
        toolInput: { path: '/workspace/wild.md' },
        toolUseId: 'tool-1',
      },
    });
    expect(result).toEqual(
      expect.objectContaining({ decision: 'deny', reason: 'wildcard-guarded' }),
    );
  });

  it('persists once-only state per declaration across runs of the same conversation', async () => {
    const onceHandler = { ...run('log', 'once.log', 'fired'), once: true };
    await writePlugin('oncely', {
      hooks: {
        PreToolUse: [
          { matcher: '^write_file$', hooks: [onceHandler] },
          { matcher: '^read_file$', hooks: [onceHandler] },
        ],
      },
    });
    await initialize();

    const firePreToolUse = async (sessionId: string, toolName: string) => {
      const registry = new HookRegistry();
      registerDeploymentPluginHooks({ registry, context: { sessionId } });
      await executeHooks({
        registry,
        matchQuery: toolName,
        input: {
          hook_event_name: 'PreToolUse',
          runId: `run-${Math.random()}`,
          toolName,
          toolInput: {},
          toolUseId: 'tool-1',
        },
      });
    };

    await firePreToolUse('conversation-once', 'write_file');
    await firePreToolUse('conversation-once', 'write_file');
    /** A sibling declaration with an identical handler is independently once-only. */
    await firePreToolUse('conversation-once', 'read_file');
    await firePreToolUse('conversation-other', 'write_file');

    const log = await fs.promises.readFile(path.join(dataDir, 'oncely', 'once.log'), 'utf8');
    expect(log.trim().split('\n')).toHaveLength(3);
  });

  it.each([
    { onGuardFailure: undefined, askDecisionSupported: true, decision: 'ask' },
    { onGuardFailure: undefined, askDecisionSupported: false, decision: 'deny' },
    { onGuardFailure: 'deny' as const, askDecisionSupported: true, decision: 'deny' },
    { onGuardFailure: 'allow' as const, askDecisionSupported: true, decision: undefined },
  ])(
    'answers for a guard that crashed by the setting ($onGuardFailure, $askDecisionSupported)',
    async ({ onGuardFailure, askDecisionSupported, decision }) => {
      const crash = { type: 'command', command: 'exit 1', commandWindows: 'exit 1' };
      await writePlugin('broken', {
        hooks: { PreToolUse: [{ hooks: [{ type: 'command' }, crash] }] },
      });
      const registry = await initializeDeploymentPlugins({
        projectRoot: base,
        env: { DEPLOYMENT_PLUGINS_DIR: pluginsDir, DEPLOYMENT_PLUGIN_DATA_DIR: dataDir },
        hookCapabilities: getDeploymentPluginHookCapabilities({ DEPLOYMENT_PLUGIN_HOOKS: 'true' }),
        config: onGuardFailure && { maxLinkedFiles: 0, onGuardFailure },
      });
      expect(registry.diagnostics()).toMatchObject([
        { code: 'hooks_invalid', message: expect.stringContaining('PreToolUse.0.hooks.0') },
      ]);

      const hooks = new HookRegistry();
      registerDeploymentPluginHooks({ registry: hooks, askDecisionSupported });
      const result = await executeHooks({
        registry: hooks,
        input: {
          hook_event_name: 'PreToolUse',
          runId: 'run-1',
          toolName: 'deploy',
          toolInput: {},
          toolUseId: 'call-1',
        },
      });
      expect(result.decision).toBe(decision);
    },
  );

  it('names a plugin as people know it when its guard fails', async () => {
    const crash = { type: 'command', command: 'exit 1', commandWindows: 'exit 1' };
    await writePlugin('broken', { hooks: { PreToolUse: [{ hooks: [crash] }] } });
    const file = path.join(pluginsDir, 'broken', 'plugin.json');
    const manifest = JSON.parse(await fs.promises.readFile(file, 'utf8'));
    const $schema = pluginSchemaId('plugin', '1.1.0');
    await fs.promises.writeFile(
      file,
      JSON.stringify({ ...manifest, $schema, displayName: 'Release helper' }),
    );
    await initializeDeploymentPlugins({
      projectRoot: base,
      env: { DEPLOYMENT_PLUGINS_DIR: pluginsDir, DEPLOYMENT_PLUGIN_DATA_DIR: dataDir },
      hookCapabilities: getDeploymentPluginHookCapabilities({ DEPLOYMENT_PLUGIN_HOOKS: 'true' }),
    });
    const hooks = new HookRegistry();
    registerDeploymentPluginHooks({ registry: hooks, askDecisionSupported: false });
    const result = await executeHooks({
      registry: hooks,
      input: {
        hook_event_name: 'PreToolUse',
        runId: 'run-1',
        toolName: 'deploy',
        toolInput: {},
        toolUseId: 'call-1',
      },
    });
    expect(result.reason).toMatch(/^A guard of the plugin "Release helper" /);
  });
});

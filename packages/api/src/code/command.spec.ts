import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { join, win32 } from 'node:path';
import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { parseCommandOutput } from 'librechat-data-provider';
import { mkdtemp, mkdir, rm, readFile } from 'node:fs/promises';
import { createBashProgrammaticToolCallingTool } from '@librechat/agents';
import type { createBashProgrammaticToolCallingSchema } from '@librechat/agents';
import type { AddressInfo } from 'node:net';
import type { WorkspaceExecuteCommandRequest } from './workspace';
import type { CodeExecutionContext } from '~/agents/execution';
import type { CodeBridgeFetch } from './bridge';
import {
  ATTACHED_WORKSPACE_NATIVE_SANDBOX_BASH_DESCRIPTION,
  ATTACHED_WORKSPACE_BASH_DESCRIPTION,
  ATTACHED_WORKSPACE_BASH_SCHEMA,
  buildAttachedWorkspaceBashDescription,
  buildAttachedWorkspaceBashSchema,
  createAttachedWorkspaceBashTool,
  createContextProgrammaticBashTool,
  createGitIdentityProgrammaticBashTool,
  resolveAttachedWorkspaceCommandTimeoutMax,
  resolveAttachedWorkspaceCommandTimeoutDefault,
  resolveAttachedWorkspaceProgrammaticTimeout,
  resolveAttachedWorkspaceQueueWaitMs,
  resolveAttachedWorkspaceRequestTimeoutMs,
  resolveBashWorkspaceCapabilities,
} from './command';
import { BACKGROUND_TOOL_INVOCATION_CONFIG_KEY } from '~/agents/invocation';

/**
 * Resolves the Bash executable for tests that run real shell commands: honors
 * `LIBRECHAT_TEST_BASH`, uses `bash` on POSIX, and locates Git Bash on Windows
 * without falling back to an ambiguous `PATH` lookup that could hit WSL.
 */
function resolveTestBash(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  exists: (file: string) => boolean = existsSync,
): string {
  const override = env.LIBRECHAT_TEST_BASH?.trim();
  if (override) {
    if (platform === 'win32' && !exists(override)) {
      throw new Error(`LIBRECHAT_TEST_BASH points to a missing executable: ${override}`);
    }
    return override;
  }
  if (platform !== 'win32') {
    return 'bash';
  }
  const candidates: string[] = [];
  const roots = [
    env.ProgramFiles ?? env.PROGRAMFILES,
    env['ProgramFiles(x86)'],
    env.LOCALAPPDATA ? win32.join(env.LOCALAPPDATA, 'Programs') : undefined,
  ];
  for (const root of roots) {
    if (!root) {
      continue;
    }
    candidates.push(win32.join(root, 'Git', 'bin', 'bash.exe'));
    candidates.push(win32.join(root, 'Git', 'usr', 'bin', 'bash.exe'));
  }
  for (const entry of (env.PATH ?? env.Path ?? '').split(';')) {
    const dir = entry.trim().replace(/^"|"$/g, '');
    if (!dir || !exists(win32.join(dir, 'git.exe'))) {
      continue;
    }
    candidates.push(win32.resolve(dir, '..', 'bin', 'bash.exe'));
    candidates.push(win32.resolve(dir, '..', 'usr', 'bin', 'bash.exe'));
    candidates.push(win32.join(dir, 'bash.exe'));
  }
  for (const candidate of candidates) {
    if (exists(candidate)) {
      return candidate;
    }
  }
  throw new Error(
    'Git Bash was not found. Install Git for Windows or set LIBRECHAT_TEST_BASH to bash.exe.',
  );
}

describe('attached workspace Bash contract', () => {
  test('distinguishes durable workspace files from per-call and operator-managed state', () => {
    expect(ATTACHED_WORKSPACE_BASH_DESCRIPTION).toContain(
      'Only registered-workspace files persist',
    );
    expect(ATTACHED_WORKSPACE_BASH_DESCRIPTION).toContain('install project dependencies there');
    expect(ATTACHED_WORKSPACE_BASH_DESCRIPTION).toContain('$HOME');
    expect(ATTACHED_WORKSPACE_BASH_DESCRIPTION).toContain(
      'temp files, and background processes are not durable',
    );
    expect(ATTACHED_WORKSPACE_BASH_DESCRIPTION).toContain('global/system packages');
    expect(ATTACHED_WORKSPACE_BASH_DESCRIPTION).toContain('not the final one');
  });

  test('describes the read-only native sandbox filesystem only when the worker advertises it', () => {
    const scratch =
      '/ and /tmp are read-only; write scratch files to $TMPDIR or the workspace. Programs that hardcode /tmp fail.';
    expect(ATTACHED_WORKSPACE_BASH_DESCRIPTION).not.toContain('read-only');
    expect(ATTACHED_WORKSPACE_NATIVE_SANDBOX_BASH_DESCRIPTION).toContain(scratch);
    expect(ATTACHED_WORKSPACE_NATIVE_SANDBOX_BASH_DESCRIPTION.replace(`- ${scratch}\n`, '')).toBe(
      ATTACHED_WORKSPACE_BASH_DESCRIPTION,
    );
    expect(buildAttachedWorkspaceBashDescription(false)).toBe(ATTACHED_WORKSPACE_BASH_DESCRIPTION);
    expect(
      buildAttachedWorkspaceBashDescription(true, undefined, true).startsWith(
        `${ATTACHED_WORKSPACE_NATIVE_SANDBOX_BASH_DESCRIPTION}\n\n`,
      ),
    ).toBe(true);
    const tool = (nativeSandbox?: boolean): string =>
      createAttachedWorkspaceBashTool({
        baseUrl: 'https://code.example.com/v1',
        authHeaders: () => ({}),
        workspaceId: 'project-a',
        nativeSandbox,
      }).description;
    expect(tool(true)).toBe(ATTACHED_WORKSPACE_NATIVE_SANDBOX_BASH_DESCRIPTION);
    expect(tool(false)).toBe(ATTACHED_WORKSPACE_BASH_DESCRIPTION);
    expect(tool()).toBe(ATTACHED_WORKSPACE_BASH_DESCRIPTION);
  });

  test('warns that a background command overlaps later ones only when it is sent detached', () => {
    const overlap =
      'A run_in_background command runs alongside later commands in the same worktree; do not background one that later commands depend on finishing first (installs, git operations).';
    expect(ATTACHED_WORKSPACE_BASH_DESCRIPTION).not.toContain('runs alongside');
    expect(ATTACHED_WORKSPACE_NATIVE_SANDBOX_BASH_DESCRIPTION).not.toContain('runs alongside');
    const detached = buildAttachedWorkspaceBashDescription(false, undefined, false, true);
    expect(detached.replace(`- ${overlap}\n`, '')).toBe(ATTACHED_WORKSPACE_BASH_DESCRIPTION);
    expect(
      buildAttachedWorkspaceBashDescription(false, undefined, true, true).replace(
        `- ${overlap}\n`,
        '',
      ),
    ).toBe(ATTACHED_WORKSPACE_NATIVE_SANDBOX_BASH_DESCRIPTION);
    expect(buildAttachedWorkspaceBashDescription(false, undefined, false, false)).toBe(
      ATTACHED_WORKSPACE_BASH_DESCRIPTION,
    );
    const tool = (detachedCommands?: boolean): string =>
      createAttachedWorkspaceBashTool({
        baseUrl: 'https://code.example.com/v1',
        authHeaders: () => ({}),
        workspaceId: 'project-a',
        detachedCommands,
      }).description;
    expect(tool(true)).toBe(detached);
    expect(tool(false)).toBe(ATTACHED_WORKSPACE_BASH_DESCRIPTION);
    expect(tool()).toBe(ATTACHED_WORKSPACE_BASH_DESCRIPTION);
  });

  test('states that commands start in cwd so the model does not also cd into it', () => {
    const { properties } = buildAttachedWorkspaceBashSchema();
    expect(properties?.command?.description).toContain(
      'It starts in cwd, or in the workspace root when cwd is omitted.',
    );
    expect(properties?.cwd?.description).toContain(
      'The command starts there; do not also cd into it.',
    );
    expect(properties?.cwd?.description).not.toContain('checkout-wide');
    expect(properties?.cwd?.description).not.toContain('.worktrees');
  });

  test('describes checkout-wide root calls only in linked-worktree lane mode', () => {
    const laneCwd = buildAttachedWorkspaceBashSchema(undefined, undefined, true).properties?.cwd
      ?.description;
    expect(laneCwd).toContain('The command starts there; do not also cd into it.');
    expect(laneCwd).toContain(
      'Pass a linked worktree directory here (e.g. ".worktrees/fix-auth") rather than cd into it: different worktrees run in parallel.',
    );
    expect(laneCwd).toContain(
      'Any other call, with or without cwd, is checkout-wide: it waits for all running worktree calls and blocks new ones until it finishes, as do file tools on paths outside .worktrees/<name>.',
    );
    expect(laneCwd).toContain(
      'Use create_worktree and remove_worktree when available so siblings can keep running.',
    );
  });

  test('keeps the command parameter persistence warning next to generated commands', () => {
    expect(ATTACHED_WORKSPACE_BASH_SCHEMA).toMatchObject({
      properties: {
        command: {
          description: expect.stringContaining(
            'Only files written inside the workspace persist between calls',
          ),
        },
      },
    });
  });
});

describe('programmatic Bash Git identity', () => {
  test('applies authorship before the SDK sends a programmatic script', async () => {
    let receivedCode = '';
    const server = createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      receivedCode = JSON.parse(body).code;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ status: 'completed', stdout: 'done', stderr: '', files: [] }));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    const bashTool = createGitIdentityProgrammaticBashTool(
      { baseUrl: `http://127.0.0.1:${port}/v1`, authHeaders: () => ({}) },
      { name: "Agent O'Brien", email: 'agent@example.com' },
    );
    try {
      const invocationConfig = {
        tags: [],
        toolCall: { toolDefs: [] },
      };
      await bashTool.func(
        { code: 'git commit -m feature', tool_manifest: [] },
        undefined,
        invocationConfig,
      );
      expect(receivedCode).toContain(`GIT_AUTHOR_NAME='Agent O'"'"'Brien'`);
      expect(receivedCode).toContain("GIT_COMMITTER_EMAIL='agent@example.com'");
      expect(receivedCode).toContain('git commit -m feature');
      expect(receivedCode).not.toContain('git config');
    } finally {
      server.close();
      await once(server, 'close');
    }
  });

  test('pins the selected project and conversation instance on the real SDK no-tools route', async () => {
    const received: {
      url?: string;
      workspace?: string | string[];
      code: string;
      workspace_instance_id?: string;
    }[] = [];
    const server = createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      received.push({
        url: req.url,
        workspace: req.headers['x-librechat-code-workspace-id'],
        ...JSON.parse(body),
      });
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ status: 'completed', stdout: 'done', stderr: '', files: [] }));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    const workspaceInstanceId = 'a'.repeat(64);
    try {
      const bashTool = createGitIdentityProgrammaticBashTool(
        {
          baseUrl: `http://127.0.0.1:${port}/v1`,
          workspaceId: 'project-a',
          workspaceInstanceId,
          authHeaders: () => ({}),
        },
        { name: 'Lia', email: 'lia@example.com' },
      );
      const invocationConfig = { tags: [], toolCall: { toolDefs: [] } };
      await bashTool.func(
        { code: 'printf done', tool_manifest: [], workspaceId: 'forged-project' },
        undefined,
        invocationConfig,
      );
      expect(received).toHaveLength(1);
      expect(received[0]).toMatchObject({
        url: '/v1/exec/programmatic',
        workspace: 'project-a',
        workspace_instance_id: workspaceInstanceId,
      });
      expect(received[0].code).toContain("GIT_AUTHOR_NAME='Lia'");
      expect(bashTool.description).toContain('selected persistent workspace');
    } finally {
      server.close();
      await once(server, 'close');
    }
  });

  test.each([false, true])(
    'preserves the complete attached SDK schema with configured defaults and identity=%s',
    (withIdentity) => {
      const context: CodeExecutionContext = {
        baseUrl: 'http://127.0.0.1:9999/v1',
        codeSessionKey: 'execute_code:stateful:attached',
        executionProfile: 'stateful',
        environmentType: 'attached',
        statefulSessions: true,
        codeWorkspace: {
          environmentId: 'machine',
          workspaceId: 'project-a',
          workspaceInstanceId: 'a'.repeat(64),
          operations: ['execute_command'],
          maxCommandTimeoutMs: 80_000,
        },
        codeEnvironmentConfigSchema: {
          limits: { defaultCommandTimeoutMs: 60_000, maxCommandTimeoutMs: 80_000 },
        },
      };
      const baseline = createBashProgrammaticToolCallingTool({
        baseUrl: context.baseUrl,
        authHeaders: () => ({}),
        executionProfile: context.executionProfile,
        workspaceId: context.codeWorkspace?.workspaceId,
        workspaceInstanceId: context.codeWorkspace?.workspaceInstanceId,
        runTimeoutMs: 80_000,
      });
      const originalSchema = structuredClone(baseline.schema) as ReturnType<
        typeof createBashProgrammaticToolCallingSchema
      >;
      const configured = createContextProgrammaticBashTool(
        () => ({}),
        context,
        withIdentity ? { name: 'Lia', email: 'lia@example.com' } : undefined,
      );
      const schema = configured.schema as ReturnType<
        typeof createBashProgrammaticToolCallingSchema
      >;
      expect(schema.properties.code).toEqual(originalSchema.properties.code);
      expect(schema.properties.code.description).toContain('ATTACHED WORKSPACE EXECUTION');
      expect(schema.properties.code.description).toContain('${LIBRECHAT_CODE_DATA_DIR:-/mnt/data}');
      expect(schema).toEqual({
        ...originalSchema,
        properties: {
          ...originalSchema.properties,
          timeout: {
            ...originalSchema.properties.timeout,
            default: 60_000,
            description: expect.stringContaining('when timeout is omitted'),
          },
        },
      });
      expect(configured.description).toBe(baseline.description);
      expect(configured.schema).not.toBe(baseline.schema);
      expect(baseline.schema).toEqual(originalSchema);
      expect(
        createContextProgrammaticBashTool(() => ({}), {
          ...context,
          codeEnvironmentConfigSchema: { limits: { maxCommandTimeoutMs: 80_000 } },
        }).schema,
      ).toEqual(originalSchema);
    },
  );

  test('uses the foreground default only when the real SDK programmatic call omits timeout', async () => {
    const received: { timeout: number; code: string }[] = [];
    const server = createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      received.push(JSON.parse(body));
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ status: 'completed', stdout: 'done', stderr: '', files: [] }));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    try {
      const bashTool = createContextProgrammaticBashTool(
        () => ({}),
        {
          baseUrl: `http://127.0.0.1:${port}/v1`,
          codeSessionKey: 'execute_code:stateful:attached',
          executionProfile: 'stateful',
          environmentType: 'attached',
          statefulSessions: true,
          codeWorkspace: {
            environmentId: 'machine',
            workspaceId: 'project-a',
            operations: ['execute_command'],
            maxCommandTimeoutMs: 80_000,
          },
          codeEnvironmentConfigSchema: {
            limits: { defaultCommandTimeoutMs: 60_000, maxCommandTimeoutMs: 80_000 },
          },
        },
        { name: 'Lia', email: 'lia@example.com' },
      );
      const invocationConfig = {
        tags: [],
        toolCall: { name: 'run_tools_with_bash', args: {}, toolDefs: [] },
      };
      for (const timeout of [undefined, 75_000, 10_000, 90_000]) {
        await bashTool.invoke(
          { code: 'printf done', tool_manifest: [], ...(timeout == null ? {} : { timeout }) },
          invocationConfig,
        );
      }
      expect(received.map(({ timeout }) => timeout)).toEqual([60_000, 75_000, 10_000, 80_000]);
      expect(received.every(({ code }) => code.includes("GIT_AUTHOR_NAME='Lia'"))).toBe(true);
      expect(bashTool.schema).toMatchObject({
        properties: {
          timeout: {
            default: 60_000,
            description: expect.stringContaining('Default: 60000 milliseconds'),
          },
        },
      });
      expect(bashTool.schema).toMatchObject({
        properties: {
          timeout: { description: expect.stringContaining('Configured cap: 80000 milliseconds') },
        },
      });
    } finally {
      server.close();
      await once(server, 'close');
    }
  });

  test.each([
    [60_000, 80_000, 50_000, undefined, 50_000, 50_000],
    [60_000, 80_000, 80_000, 65_000, 38_750, 38_750],
    [120_000, 80_000, 80_000, undefined, 80_000, 75_000],
    [1, 80_000, 80_000, undefined, 1_000, 75_000],
    [undefined, 80_000, 80_000, undefined, 80_000, 75_000],
    [undefined, undefined, 90_000, undefined, 30_000, 30_000],
  ])(
    'keeps real SDK defaults and explicit calls within admin/worker/HTTP ceilings (%s, %s, %s, %s)',
    async (
      defaultCommandTimeoutMs,
      maxCommandTimeoutMs,
      upstreamMaxTimeoutMs,
      maxRequestTimeoutMs,
      expectedDefault,
      expectedExplicit,
    ) => {
      const received: { timeout: number }[] = [];
      const server = createServer(async (req, res) => {
        let body = '';
        for await (const chunk of req) body += chunk;
        received.push(JSON.parse(body));
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ status: 'completed', stdout: 'done', stderr: '', files: [] }));
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const { port } = server.address() as AddressInfo;
      try {
        const bashTool = createContextProgrammaticBashTool(() => ({}), {
          baseUrl: `http://127.0.0.1:${port}/v1`,
          codeSessionKey: 'execute_code:stateful:attached',
          executionProfile: 'stateful',
          environmentType: 'attached',
          statefulSessions: true,
          codeWorkspace: {
            environmentId: 'machine',
            workspaceId: 'project-a',
            operations: ['execute_command'],
            maxCommandTimeoutMs: upstreamMaxTimeoutMs,
          },
          codeEnvironmentConfigSchema: {
            limits: { defaultCommandTimeoutMs, maxCommandTimeoutMs, maxRequestTimeoutMs },
          },
        });
        const config = { tags: [], toolCall: { toolDefs: [] } };
        await bashTool.func({ code: 'printf done', tool_manifest: [] }, undefined, config);
        await bashTool.func(
          { code: 'printf done', tool_manifest: [], timeout: 75_000 },
          undefined,
          config,
        );
        expect(received.map(({ timeout }) => timeout)).toEqual([expectedDefault, expectedExplicit]);
        expect(bashTool.schema).toMatchObject({
          properties: { timeout: { default: expectedDefault } },
        });
      } finally {
        server.close();
        await once(server, 'close');
      }
    },
  );

  test('refuses a newly configured programmatic ceiling below the SDK floor instead of raising it', () => {
    expect(() =>
      createContextProgrammaticBashTool(() => ({}), {
        baseUrl: 'http://127.0.0.1:9999/v1',
        codeSessionKey: 'execute_code:stateful:attached',
        executionProfile: 'stateful',
        environmentType: 'attached',
        statefulSessions: true,
        codeEnvironmentConfigSchema: {
          limits: { defaultCommandTimeoutMs: 1, maxCommandTimeoutMs: 500 },
        },
      }),
    ).toThrow('requires a timeout ceiling of at least 1000 milliseconds');
  });

  test('resolves the programmatic ceiling independently of the foreground default', () => {
    expect(
      resolveAttachedWorkspaceProgrammaticTimeout(
        { limits: { defaultCommandTimeoutMs: 60_000, maxCommandTimeoutMs: 80_000 } },
        70_000,
      ),
    ).toBe(70_000);
    expect(
      resolveAttachedWorkspaceProgrammaticTimeout(
        { limits: { defaultCommandTimeoutMs: 60_000, maxCommandTimeoutMs: 80_000 } },
        50_000,
      ),
    ).toBe(50_000);
    expect(
      resolveAttachedWorkspaceProgrammaticTimeout({ limits: { defaultCommandTimeoutMs: 60_000 } }),
    ).toBe(30_000);
    expect(
      resolveAttachedWorkspaceProgrammaticTimeout(
        {
          limits: {
            defaultCommandTimeoutMs: 60_000,
            maxCommandTimeoutMs: 80_000,
            maxRequestTimeoutMs: 65_000,
          },
        },
        80_000,
      ),
    ).toBe(38_750);
  });

  test('preserves the foreground timeout while bounding an explicit admin override', () => {
    expect(resolveAttachedWorkspaceProgrammaticTimeout(undefined, 90_000)).toBe(30_000);
    expect(
      resolveAttachedWorkspaceProgrammaticTimeout(
        { limits: { maxCommandTimeoutMs: 120_000 } },
        90_000,
      ),
    ).toBe(90_000);
    expect(
      resolveAttachedWorkspaceProgrammaticTimeout(
        { limits: { maxCommandTimeoutMs: 60_000 } },
        90_000,
      ),
    ).toBe(60_000);
  });
});

function commandResponse(overrides: Record<string, unknown> = {}): Response {
  return new Response(
    JSON.stringify({
      protocolVersion: 1,
      operation: 'execute_command',
      workspaceId: 'project-a',
      exitCode: 0,
      stdout: 'ready\n',
      stderr: '',
      truncated: false,
      timedOut: false,
      ...overrides,
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

describe('createAttachedWorkspaceBashTool', () => {
  test('runs commands on an explicitly selected writable target when the default cannot execute', async () => {
    const context: CodeExecutionContext = {
      baseUrl: 'https://code.example.com/v1',
      codeSessionKey: 'test',
      executionProfile: 'stateful',
      statefulSessions: true,
      environmentType: 'attached',
      codeWorkspace: {
        environmentId: 'machine',
        workspaceId: 'project-a',
        operations: ['read_file'],
      },
      additionalCodeWorkspaces: [
        { environmentId: 'machine', workspaceId: 'secondary', operations: ['execute_command'] },
      ],
    };
    const capabilities = resolveBashWorkspaceCapabilities(context);
    expect(capabilities).toEqual({ available: true, defaultCanExecute: false });
    expect(resolveBashWorkspaceCapabilities({ ...context, additionalCodeWorkspaces: [] })).toEqual({
      available: false,
      defaultCanExecute: false,
    });
    const fetchImpl = jest.fn(async () => commandResponse({ workspaceId: 'secondary' }));
    const bash = createAttachedWorkspaceBashTool({
      baseUrl: 'https://code.example.com/v1',
      authHeaders: () => ({}),
      workspaceId: 'project-a',
      defaultCanExecute: capabilities.defaultCanExecute,
      additionalWorkspaces: context.additionalCodeWorkspaces,
      fetchImpl,
    });

    await expect(bash.invoke({ command: 'echo ready' })).rejects.toThrow(
      'Choose an attached workspace that can run commands',
    );
    expect(fetchImpl).not.toHaveBeenCalled();
    await expect(bash.invoke({ command: 'echo ready', workspace: 'secondary' })).resolves.toContain(
      'ready',
    );
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  test('refuses arguments outside its schema before running anything', async () => {
    const fetchImpl = jest.fn(async () => commandResponse({ stdout: 'ready' }));
    const bash = createAttachedWorkspaceBashTool({
      baseUrl: 'https://code.example.com/v1',
      authHeaders: () => ({}),
      workspaceId: 'project-a',
      linkedWorktrees: true,
      fetchImpl,
    });

    await expect(bash.invoke({ command: 'git status', worktree: 'fix-auth' })).rejects.toThrow(
      'bash_tool does not accept the argument "worktree", so nothing was run. Remove it and retry. To target a linked worktree, use a path under workspace/.worktrees/<name>/ for file tools, or cwd for bash_tool.',
    );
    await expect(bash.invoke({ command: 'ls', dir: 'src', shell: 'zsh' })).rejects.toThrow(
      'bash_tool does not accept the arguments "dir", "shell", so nothing was run.',
    );
    expect(fetchImpl).not.toHaveBeenCalled();
    await expect(
      bash.invoke({ command: 'git status', cwd: '.worktrees/fix-auth', intent: 'Check status' }),
    ).resolves.toContain('ready');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  test('rejects an explicit workspace after its attachment is revoked', async () => {
    const fetchImpl = jest.fn(async () => commandResponse());
    const bash = createAttachedWorkspaceBashTool({
      baseUrl: 'https://code.example.com/v1',
      authHeaders: () => ({}),
      workspaceId: 'project-a',
      fetchImpl,
    });

    await expect(
      bash.invoke({ command: 'echo unavailable', workspace: 'removed' }),
    ).rejects.toThrow('The requested workspace is no longer attached');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test('edits, tests and pushes on a secondary checkout while omitted targets keep the default', async () => {
    const root = await mkdtemp(join(tmpdir(), 'workspace-routing-'));
    const agents = join(root, 'agents');
    const librechat = join(root, 'librechat');
    const upstream = join(root, 'upstream.git');
    const git = (cwd: string, ...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=Lia', '-c', 'user.email=lia@example.com', ...args], {
        cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    try {
      await Promise.all([mkdir(agents), mkdir(librechat), mkdir(upstream)]);
      git(agents, 'init');
      git(librechat, 'init');
      git(upstream, 'init', '--bare');
      await Promise.all([mkdir(join(agents, 'marker')), mkdir(join(librechat, 'marker'))]);
      git(librechat, 'remote', 'add', 'origin', upstream);
      const requests: string[] = [];
      const tool = createAttachedWorkspaceBashTool({
        baseUrl: 'https://code.example.com/v1',
        authHeaders: () => ({}),
        workspaceId: 'clickhouse-agents',
        additionalWorkspaces: [
          {
            environmentId: 'same-worker',
            workspaceId: 'librechat',
            operations: ['execute_command'],
          },
        ],
        fetchImpl: async (_url, init) => {
          const request = JSON.parse(String(init?.body)) as WorkspaceExecuteCommandRequest;
          requests.push(request.workspaceId);
          const cwd = request.workspaceId === 'librechat' ? librechat : agents;
          const stdout = execFileSync(resolveTestBash(), ['-e', '-c', request.command], {
            cwd,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          return commandResponse({ workspaceId: request.workspaceId, stdout });
        },
      });
      await tool.invoke({ command: 'printf agents > marker/result' });
      await tool.invoke({ workspace: 'librechat', command: 'printf upstream > marker/result' });
      await tool.invoke({
        workspace: 'librechat',
        command: 'test "$(cat marker/result)" = upstream',
      });
      await tool.invoke({
        workspace: 'librechat',
        command:
          'git add marker/result && git -c user.name=Lia -c user.email=lia@example.com commit -m workspace-test && git push origin HEAD:refs/heads/test',
      });
      await tool.invoke({ command: 'test "$(cat marker/result)" = agents' });
      await expect(tool.invoke({ workspace: 'unattached', command: 'exit 1' })).rejects.toThrow();
      expect(requests).toEqual([
        'clickhouse-agents',
        'librechat',
        'librechat',
        'librechat',
        'clickhouse-agents',
      ]);
      expect(await readFile(join(agents, 'marker/result'), 'utf8')).toBe('agents');
      expect(git(upstream, 'show', 'refs/heads/test:marker/result')).toBe('upstream');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test.each([
    [60_000, 80_000, undefined, 60_000],
    [120_000, 80_000, undefined, 80_000],
    [60_000, 80_000, 65_000, 38_750],
    [60_000, 5_000, undefined, 5_000],
    [1, 80_000, undefined, 1],
  ])(
    'bounds foreground default %i by ceiling %i and HTTP budget %s',
    async (defaultTimeoutMs, maxTimeoutMs, maxRequestTimeoutMs, expected) => {
      const fetchImpl: CodeBridgeFetch = jest.fn(async () => commandResponse());
      const bashTool = createAttachedWorkspaceBashTool({
        baseUrl: 'https://code.example.com/v1',
        authHeaders: () => ({}),
        workspaceId: 'project-a',
        defaultTimeoutMs,
        maxTimeoutMs,
        maxRequestTimeoutMs,
        fetchImpl,
      });
      await bashTool.invoke({ command: 'npm test' });
      expect(JSON.parse(String((fetchImpl as jest.Mock).mock.calls[0][1]?.body))).toMatchObject({
        timeoutMs: expected,
      });
      expect(bashTool.schema).toMatchObject({
        properties: {
          timeoutMs: {
            description: expect.stringContaining(`Defaults to ${expected} for foreground calls`),
          },
        },
      });
    },
  );

  test('keeps explicit and background timeouts independent of the foreground default', async () => {
    const fetchImpl: CodeBridgeFetch = jest.fn(async () => commandResponse());
    const bashTool = createAttachedWorkspaceBashTool({
      baseUrl: 'https://code.example.com/v1',
      authHeaders: () => ({}),
      workspaceId: 'project-a',
      defaultTimeoutMs: 60_000,
      maxTimeoutMs: 80_000,
      fetchImpl,
    });
    await bashTool.invoke({ command: 'npm test', timeoutMs: 10_000 });
    await bashTool.invoke(
      { command: 'npm test' },
      { configurable: { [BACKGROUND_TOOL_INVOCATION_CONFIG_KEY]: true } },
    );
    await bashTool.invoke(
      { command: 'npm test', timeoutMs: 20_000 },
      { configurable: { [BACKGROUND_TOOL_INVOCATION_CONFIG_KEY]: true } },
    );
    expect(
      (fetchImpl as jest.Mock).mock.calls.map(
        ([, init]) => JSON.parse(String(init?.body)).timeoutMs,
      ),
    ).toEqual([10_000, 80_000, 20_000]);
  });

  test.each(['packages/api', 'workspace/packages/api'])(
    'starts a command in the same folder for cwd %s',
    async (cwd) => {
      const fetchImpl: CodeBridgeFetch = jest.fn(async () => commandResponse());
      const bashTool = createAttachedWorkspaceBashTool({
        baseUrl: 'https://code.example.com/v1',
        authHeaders: () => ({}),
        workspaceId: 'project-a',
        fetchImpl,
      });

      const output = await bashTool.invoke({ command: 'npm test', cwd });

      const [, init] = (fetchImpl as jest.Mock).mock.calls[0];
      expect(JSON.parse(String(init?.body))).toMatchObject({ cwd: 'packages/api' });
      expect(output).toContain('[starting directory: "workspace/packages/api"]');
    },
  );

  describe('detached background commands', () => {
    const background = { configurable: { [BACKGROUND_TOOL_INVOCATION_CONFIG_KEY]: true } };
    const environment = {
      fingerprint: 'a'.repeat(64),
      repo: 'example/app',
      ref: 'main',
      actions: ['typecheck'],
    };
    const sentRequests = (fetchImpl: CodeBridgeFetch): WorkspaceExecuteCommandRequest[] =>
      (fetchImpl as jest.Mock).mock.calls.map(([, init]) => JSON.parse(String(init?.body)));

    test('marks only a background command detached once the worker negotiated it', async () => {
      const fetchImpl: CodeBridgeFetch = jest.fn(async () => commandResponse());
      const bashTool = createAttachedWorkspaceBashTool({
        baseUrl: 'https://code.example.com/v1',
        authHeaders: () => ({}),
        workspaceId: 'project-a',
        detachedCommands: true,
        environment,
        fetchImpl,
      });

      await bashTool.invoke({ command: 'npm test', cwd: 'packages/api' }, background);
      await bashTool.invoke({ command: 'npm test', cwd: 'packages/api' });
      await bashTool.invoke(
        { command: 'npm test' },
        { configurable: { [BACKGROUND_TOOL_INVOCATION_CONFIG_KEY]: false } },
      );
      await bashTool.invoke({ environmentAction: 'typecheck' }, background);

      const [detached, foreground, unmarked, action] = sentRequests(fetchImpl);
      expect(detached).toEqual({
        protocolVersion: 1,
        operation: 'execute_command',
        workspaceId: 'project-a',
        command: 'npm test',
        cwd: 'packages/api',
        timeoutMs: 30_000,
        maxOutputBytes: 256 * 1024,
        detached: true,
      });
      expect(foreground).toMatchObject({ command: 'npm test', cwd: 'packages/api' });
      expect(foreground).not.toHaveProperty('detached');
      expect(unmarked).not.toHaveProperty('detached');
      expect(action).toMatchObject({
        environmentAction: { name: 'typecheck', fingerprint: 'a'.repeat(64) },
      });
      expect(action).not.toHaveProperty('detached');
    });

    test.each([
      ['the worker does not advertise it or the environment opted out', false],
      ['the capability was never resolved', undefined],
    ])('keeps a background command attached when %s', async (_case, detachedCommands) => {
      const fetchImpl: CodeBridgeFetch = jest.fn(async () => commandResponse());
      const bashTool = createAttachedWorkspaceBashTool({
        baseUrl: 'https://code.example.com/v1',
        authHeaders: () => ({}),
        workspaceId: 'project-a',
        detachedCommands,
        fetchImpl,
      });

      await bashTool.invoke({ command: 'npm test' }, background);
      await bashTool.invoke({ command: 'npm test' });

      expect(sentRequests(fetchImpl)).toEqual([
        {
          protocolVersion: 1,
          operation: 'execute_command',
          workspaceId: 'project-a',
          command: 'npm test',
          timeoutMs: 30_000,
          maxOutputBytes: 256 * 1024,
        },
        {
          protocolVersion: 1,
          operation: 'execute_command',
          workspaceId: 'project-a',
          command: 'npm test',
          timeoutMs: 30_000,
          maxOutputBytes: 256 * 1024,
        },
      ]);
    });

    test('stays detached when the command is routed into a linked-worktree lane', async () => {
      const fetchImpl: CodeBridgeFetch = jest.fn(async () => commandResponse());
      const bashTool = createAttachedWorkspaceBashTool({
        baseUrl: 'https://code.example.com/v1',
        authHeaders: () => ({}),
        workspaceId: 'project-a',
        linkedWorktrees: true,
        detachedCommands: true,
        fetchImpl,
      });

      await bashTool.invoke({ command: 'npm test', cwd: '.worktrees/fix-a/api' }, background);
      await bashTool.invoke({ command: 'npm test', cwd: '.worktrees/fix-a/api' });

      const [detached, foreground] = sentRequests(fetchImpl);
      expect(detached).toEqual({
        protocolVersion: 1,
        operation: 'execute_command',
        workspaceId: 'project-a',
        command: 'npm test',
        cwd: 'api',
        worktree: 'fix-a',
        timeoutMs: 30_000,
        maxOutputBytes: 256 * 1024,
        detached: true,
      });
      expect(foreground).toMatchObject({ cwd: 'api', worktree: 'fix-a' });
      expect(foreground).not.toHaveProperty('detached');
    });

    const durableAdmission = {
      durableRequests: true,
      initialDelayMs: 1000,
      maxDelayMs: 30000,
      multiplier: 1,
      jitterRatio: 0,
    };
    const commandResult = {
      protocolVersion: 1,
      operation: 'execute_command',
      workspaceId: 'primary',
      exitCode: 0,
      stdout: 'ready',
      stderr: '',
      timedOut: false,
      truncated: false,
    };

    test('stays detached on the durable transport', async () => {
      const fetchImpl = jest.fn().mockImplementation(async (url, init) => {
        if (String(url).endsWith('/capabilities'))
          return new Response(JSON.stringify({ durableWorkspaceRequests: 1 }));
        return new Response(
          JSON.stringify({
            requestId: init.headers['X-LibreChat-Workspace-Request-Id'],
            state: 'completed',
            result: commandResult,
          }),
          { status: 202 },
        );
      });
      const bash = createAttachedWorkspaceBashTool({
        baseUrl: 'https://code.example/v1',
        workspaceId: 'primary',
        authHeaders: () => ({}),
        maxTimeoutMs: 70000,
        maxRequestTimeoutMs: 60000,
        admission: durableAdmission,
        detachedCommands: true,
        fetchImpl,
      });

      expect(await bash.invoke({ command: 'echo ready' }, background)).toContain('ready');
      const [url, init] = fetchImpl.mock.calls[1];
      expect(url).toBe('https://code.example/v1/workspace-tools/requests');
      expect(JSON.parse(init.body)).toEqual({
        protocolVersion: 1,
        operation: 'execute_command',
        workspaceId: 'primary',
        command: 'echo ready',
        timeoutMs: 70000,
        maxOutputBytes: 256 * 1024,
        detached: true,
      });
    });

    test('stays detached when the synchronous fallback rebuilds the request', async () => {
      const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now());
      try {
        const fetchImpl = jest
          .fn()
          .mockResolvedValueOnce(new Response('{}', { status: 404 }))
          .mockResolvedValueOnce(new Response(JSON.stringify(commandResult)));
        const bash = createAttachedWorkspaceBashTool({
          baseUrl: 'https://code.example/v1',
          workspaceId: 'primary',
          authHeaders: () => ({}),
          maxTimeoutMs: 70000,
          maxRequestTimeoutMs: 60000,
          admission: durableAdmission,
          detachedCommands: true,
          fetchImpl,
        });

        expect(await bash.invoke({ command: 'echo ready' }, background)).toContain('ready');
        const [url, init] = fetchImpl.mock.calls[1];
        expect(url).toBe('https://code.example/v1/workspace-tools/execute');
        expect(JSON.parse(init.body)).toEqual({
          protocolVersion: 1,
          operation: 'execute_command',
          workspaceId: 'primary',
          command: 'echo ready',
          timeoutMs: 35000,
          maxOutputBytes: 256 * 1024,
          detached: true,
        });
      } finally {
        clock.mockRestore();
      }
    });
  });

  test.each([0, -1, 1.5, NaN, Infinity])(
    'falls back safely for invalid foreground default %s',
    (defaultTimeoutMs) => {
      expect(resolveAttachedWorkspaceCommandTimeoutDefault(defaultTimeoutMs, 80_000)).toBe(30_000);
    },
  );

  test('does not raise the command ceiling when only a foreground default is configured', () => {
    const maxTimeoutMs = resolveAttachedWorkspaceCommandTimeoutMax({
      limits: { defaultCommandTimeoutMs: 60_000 },
    });
    expect(maxTimeoutMs).toBe(30_000);
    expect(resolveAttachedWorkspaceCommandTimeoutDefault(60_000, maxTimeoutMs)).toBe(30_000);
    const upstreamMax = resolveAttachedWorkspaceCommandTimeoutMax(
      { limits: { defaultCommandTimeoutMs: 60_000 } },
      50_000,
    );
    expect(resolveAttachedWorkspaceCommandTimeoutDefault(60_000, upstreamMax)).toBe(50_000);
  });

  test('honors a zero Code API rate-limit retry budget', async () => {
    const fetchImpl: CodeBridgeFetch = jest.fn(
      async () => new Response(JSON.stringify({ error: 'rate_limited' }), { status: 429 }),
    );
    const bashTool = createAttachedWorkspaceBashTool({
      baseUrl: 'https://code.example.com/v1',
      authHeaders: () => ({}),
      workspaceId: 'project-a',
      codeApiMaxRetryWaitMs: 0,
      fetchImpl,
    });

    await expect(bashTool.invoke({ command: 'pwd' })).rejects.toThrow(
      'The operation was not started',
    );
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  test('dispatches commands to the resolved conversation workspace instance', async () => {
    const fetchImpl: CodeBridgeFetch = jest.fn(async () => commandResponse());
    const workspaceInstanceId = 'e'.repeat(64);
    const bashTool = createAttachedWorkspaceBashTool({
      baseUrl: 'https://code.example.com/v1/',
      authHeaders: () => ({}),
      workspaceId: 'project-a',
      workspaceInstanceId,
      fetchImpl,
    });

    await bashTool.invoke({ command: 'pwd' });

    const [, options] = (fetchImpl as jest.Mock).mock.calls[0];
    expect(JSON.parse(options.body)).toMatchObject({
      workspaceId: 'project-a',
      workspaceInstanceId,
    });
  });

  test('dispatches only advertised named actions with the resolved definition fingerprint', async () => {
    const fetchImpl: CodeBridgeFetch = jest.fn(async () => commandResponse());
    const bashTool = createAttachedWorkspaceBashTool({
      baseUrl: 'https://code.example.com/v1/',
      authHeaders: () => ({}),
      workspaceId: 'project-a',
      environment: {
        fingerprint: 'a'.repeat(64),
        repo: 'example/app',
        ref: 'main',
        actions: ['typecheck'],
      },
      fetchImpl,
    });
    const content = await bashTool.invoke({ environmentAction: 'typecheck' });
    expect(content).toContain('[starting directory: "workspace/"]');
    expect(content).not.toContain('directory hint');
    const [, options] = (fetchImpl as jest.Mock).mock.calls[0];
    expect(JSON.parse(options.body)).toMatchObject({
      workspaceId: 'project-a',
      environmentAction: { name: 'typecheck', fingerprint: 'a'.repeat(64) },
      timeoutMs: 30000,
    });
    for (const input of [
      { environmentAction: 'missing' },
      { environmentAction: 'typecheck', command: 'rm x' },
      { environmentAction: 'typecheck', cwd: 'other' },
      {},
    ]) {
      await expect(bashTool.invoke(input)).rejects.toThrow();
    }
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
  test('disconnects the actual HTTP request when an invoked command is cancelled', async () => {
    let markStarted!: () => void;
    let markDisconnected!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const disconnected = new Promise<void>((resolve) => {
      markDisconnected = resolve;
    });
    const server = createServer(async (req, res) => {
      for await (const _chunk of req) {
        /* Consume the complete request before cancellation. */
      }
      res.once('close', () => {
        if (!res.writableEnded) markDisconnected();
      });
      markStarted();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    const bashTool = createAttachedWorkspaceBashTool({
      baseUrl: `http://127.0.0.1:${port}/v1`,
      authHeaders: () => ({}),
      workspaceId: 'project-a',
    });
    const controller = new AbortController();
    try {
      const invocation = bashTool.invoke({ command: 'sleep 30' }, { signal: controller.signal });
      const settled = invocation.then(
        () => ({ rejected: false }),
        () => ({ rejected: true }),
      );
      await started;
      controller.abort();
      expect((await settled).rejected).toBe(true);
      await disconnected;
    } finally {
      server.closeAllConnections();
      server.close();
      await once(server, 'close');
    }
  });

  test('executes in the selected workspace and relative working directory', async () => {
    const fetchImpl: CodeBridgeFetch = jest.fn(async () => commandResponse());
    const authHeaders = jest.fn().mockResolvedValue({
      Authorization: 'Bearer jwt',
      'X-LibreChat-Code-Worker-ID': 'user-worker',
    });
    const bashTool = createAttachedWorkspaceBashTool({
      baseUrl: 'https://code.example.com/v1/',
      authHeaders,
      workspaceId: 'project-a',
      fetchImpl,
    });

    await expect(
      bashTool.func({ command: 'pwd', cwd: 'packages/api' }, undefined, {}),
    ).resolves.toEqual([
      '[starting directory: "workspace/packages/api"]\nstdout:\nready\n\n[exit code: 0]',
      {},
    ]);

    expect(authHeaders).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledWith(
      'https://code.example.com/v1/workspace-tools/execute',
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: 'Bearer jwt',
          'X-LibreChat-Code-Worker-ID': 'user-worker',
        }),
      }),
    );
    const request = JSON.parse(String((fetchImpl as jest.Mock).mock.calls[0][1]?.body));
    expect(request).toEqual({
      protocolVersion: 1,
      operation: 'execute_command',
      workspaceId: 'project-a',
      command: 'pwd',
      cwd: 'packages/api',
      timeoutMs: 30_000,
      maxOutputBytes: 256 * 1024,
    });
  });

  test('runs a command whose working directory is a linked worktree in that lane', async () => {
    const fetchImpl: CodeBridgeFetch = jest.fn(async () => commandResponse());
    const bashTool = createAttachedWorkspaceBashTool({
      baseUrl: 'https://code.example.com/v1',
      authHeaders: () => ({}),
      workspaceId: 'project-a',
      linkedWorktrees: true,
      fetchImpl,
    });

    expect(JSON.stringify(bashTool.schema)).toContain('.worktrees/<name>');
    const [content] = await bashTool.func(
      { command: 'npm test', cwd: '.worktrees/fix-a/api' },
      undefined,
      {},
    );
    expect(content).toContain('[starting directory: "workspace/.worktrees/fix-a/api"]');

    const request = JSON.parse(String((fetchImpl as jest.Mock).mock.calls[0][1]?.body));
    expect(request).toMatchObject({ command: 'npm test', cwd: 'api', worktree: 'fix-a' });
  });

  test('reports the workspace root even when a command produces no output', async () => {
    const bashTool = createAttachedWorkspaceBashTool({
      baseUrl: 'https://code.example.com/v1',
      authHeaders: () => ({}),
      workspaceId: 'project-a',
      fetchImpl: async () => commandResponse({ stdout: '' }),
    });

    await expect(bashTool.invoke({ command: 'true' })).resolves.toBe(
      '[starting directory: "workspace/"]\nCommand completed with no output.\n[exit code: 0]',
    );
  });

  test.each([
    'cd packages/api && npm test',
    '\n\tcd "packages/api" && pwd -P',
    'cd missing && npm test || printf fallback',
    'cd "$DIRECTORY" && npm test',
    'cd .. && pwd',
    'cd ./packages && pwd -P',
    'cd',
  ])('preserves the script and root lane while suggesting cwd: %s', async (command) => {
    const fetchImpl: CodeBridgeFetch = jest.fn(async () => commandResponse());
    const bashTool = createAttachedWorkspaceBashTool({
      baseUrl: 'https://code.example.com/v1',
      authHeaders: () => ({}),
      workspaceId: 'project-a',
      linkedWorktrees: true,
      fetchImpl,
    });

    const content = await bashTool.invoke({ command });
    expect(content).toContain('[starting directory: "workspace/"]');
    expect(content).toContain('pass cwd instead of a leading cd');
    expect(content).toContain(
      'does not select a linked-worktree lane, so this call ran checkout-wide.',
    );
    expect(content).toContain('This command was not rewritten; do not rerun it');
    const request = JSON.parse(String((fetchImpl as jest.Mock).mock.calls[0][1]?.body));
    expect(request.command).toBe(command);
    expect(request).not.toHaveProperty('cwd');
    expect(request).not.toHaveProperty('worktree');
  });

  test('keeps cd worktree scripts root-scoped and directory feedback stateless', async () => {
    const fetchImpl: CodeBridgeFetch = jest.fn(async () => commandResponse());
    const bashTool = createAttachedWorkspaceBashTool({
      baseUrl: 'https://code.example.com/v1',
      authHeaders: () => ({}),
      workspaceId: 'project-a',
      linkedWorktrees: true,
      fetchImpl,
    });
    const command = 'cd .worktrees/fix-a && npm test';
    await bashTool.invoke({ command });
    const content = await bashTool.invoke({ command: 'pwd' });
    expect(content).toContain('[starting directory: "workspace/"]');
    expect(content).not.toContain('directory hint');
    const requests = (fetchImpl as jest.Mock).mock.calls.map((call) =>
      JSON.parse(String(call[1]?.body)),
    );
    expect(requests[0].command).toBe(command);
    for (const request of requests) {
      expect(request).not.toHaveProperty('cwd');
      expect(request).not.toHaveProperty('worktree');
    }
  });

  test('escapes directory labels and does not mistake command names for cd', async () => {
    const fetchImpl: CodeBridgeFetch = jest.fn(async () => commandResponse());
    const bashTool = createAttachedWorkspaceBashTool({
      baseUrl: 'https://code.example.com/v1',
      authHeaders: () => ({}),
      workspaceId: 'project-a',
      fetchImpl,
    });
    const cwd = 'folder\t"name';
    const content = await bashTool.invoke({ command: 'cdrom --help', cwd });
    expect(content).toContain(`[starting directory: ${JSON.stringify(`workspace/${cwd}`)}]`);
    expect(content).not.toContain('directory hint');
    expect(JSON.parse(String((fetchImpl as jest.Mock).mock.calls[0][1]?.body)).cwd).toBe(cwd);
  });

  test('never suggests linked-worktree routing when it was not negotiated', async () => {
    const bashTool = createAttachedWorkspaceBashTool({
      baseUrl: 'https://code.example.com/v1',
      authHeaders: () => ({}),
      workspaceId: 'project-a',
      fetchImpl: async () => commandResponse(),
    });
    const content = await bashTool.invoke({ command: 'cd child && pwd', cwd: 'parent' });
    expect(content).toContain('[starting directory: "workspace/parent"]');
    expect(content).toContain('directory hint');
    expect(content).not.toContain('linked-worktree lane');
  });

  test('reports the starting directory without changing real Bash state or fallback behavior', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'lc-command-directory-'));
    try {
      const root = join(directory, 'project');
      await mkdir(join(root, 'child'), { recursive: true });
      const run = (command: string, cwd: string) =>
        execFileSync(resolveTestBash(), ['-c', command], {
          cwd,
          encoding: 'utf8',
        });
      const physicalRoot = `${run('pwd -P', directory).trimEnd()}/project`;
      const physicalChild = `${physicalRoot}/child`;
      const fetchImpl: CodeBridgeFetch = async (_url, init) => {
        const request = JSON.parse(String(init?.body)) as WorkspaceExecuteCommandRequest;
        const stdout = run(request.command, request.cwd ? join(root, request.cwd) : root);
        return commandResponse({ stdout });
      };
      const bashTool = createAttachedWorkspaceBashTool({
        baseUrl: 'https://code.example.com/v1',
        authHeaders: () => ({}),
        workspaceId: 'project-a',
        fetchImpl,
      });
      const content = await bashTool.invoke({ command: 'pwd -P && cd ./child && pwd -P' });
      expect(content.split('\n', 1)[0]).toBe('[starting directory: "workspace/"]');
      expect(content).toContain(`stdout:\n${physicalRoot}\n${physicalChild}\n`);
      const fallback = await bashTool.invoke({
        command: 'pwd -P && { cd ./missing 2>/dev/null || printf "fallback\\n"; } && pwd -P',
      });
      expect(fallback).toContain(`stdout:\n${physicalRoot}\nfallback\n${physicalRoot}\n`);
      const next = await bashTool.invoke({ command: 'pwd -P' });
      expect(next).toContain(`stdout:\n${physicalRoot}\n`);
      const scoped = await bashTool.invoke({ command: 'pwd -P', cwd: 'child' });
      expect(scoped.split('\n', 1)[0]).toBe('[starting directory: "workspace/child"]');
      expect(scoped).toContain(`stdout:\n${physicalChild}\n`);
    } finally {
      await rm(directory, { recursive: true, force: true, maxRetries: 3 });
    }
  });

  test('resolves Git Bash on Windows without falling back to WSL bash', () => {
    expect(resolveTestBash({}, 'linux', () => false)).toBe('bash');
    expect(resolveTestBash({ LIBRECHAT_TEST_BASH: ' /custom/bash ' }, 'linux', () => false)).toBe(
      '/custom/bash',
    );
    expect(
      resolveTestBash(
        { LIBRECHAT_TEST_BASH: 'D:\\Tools\\Git\\bin\\bash.exe' },
        'win32',
        (file) => file === 'D:\\Tools\\Git\\bin\\bash.exe',
      ),
    ).toBe('D:\\Tools\\Git\\bin\\bash.exe');
    expect(() =>
      resolveTestBash({ LIBRECHAT_TEST_BASH: 'D:\\missing\\bash.exe' }, 'win32', () => false),
    ).toThrow('LIBRECHAT_TEST_BASH points to a missing executable');
    expect(
      resolveTestBash(
        { ProgramFiles: 'C:\\Program Files' },
        'win32',
        (file) => file === 'C:\\Program Files\\Git\\bin\\bash.exe',
      ),
    ).toBe('C:\\Program Files\\Git\\bin\\bash.exe');
    expect(
      resolveTestBash(
        { PATH: 'C:\\Windows\\System32;D:\\Portable\\Git\\cmd' },
        'win32',
        (file) =>
          file === 'C:\\Windows\\System32\\bash.exe' ||
          file === 'D:\\Portable\\Git\\cmd\\git.exe' ||
          file === 'D:\\Portable\\Git\\bin\\bash.exe',
      ),
    ).toBe('D:\\Portable\\Git\\bin\\bash.exe');
    expect(() =>
      resolveTestBash(
        { PATH: 'C:\\Windows\\System32' },
        'win32',
        (file) => file === 'C:\\Windows\\System32\\bash.exe',
      ),
    ).toThrow('LIBRECHAT_TEST_BASH');
  });

  test('forwards a bounded per-call execution timeout', async () => {
    const fetchImpl: CodeBridgeFetch = jest.fn(async () => commandResponse());
    const bashTool = createAttachedWorkspaceBashTool({
      baseUrl: 'https://code.example.com/v1',
      authHeaders: () => ({}),
      workspaceId: 'project-a',
      maxTimeoutMs: 300_000,
      fetchImpl,
    });

    await bashTool.invoke({ command: 'npm test', timeoutMs: 300_000 });

    const request = JSON.parse(String((fetchImpl as jest.Mock).mock.calls[0][1]?.body));
    expect(request).toMatchObject({ command: 'npm test', timeoutMs: 300_000 });
  });

  test('preserves the historical 30-second ceiling unless an administrator raises it', async () => {
    const fetchImpl: CodeBridgeFetch = jest.fn(async () => commandResponse());
    const bashTool = createAttachedWorkspaceBashTool({
      baseUrl: 'https://code.example.com/v1',
      authHeaders: () => ({}),
      workspaceId: 'project-a',
      fetchImpl,
    });

    await expect(
      bashTool.func({ command: 'npm test', timeoutMs: 30_001 }, undefined, {}),
    ).rejects.toThrow('deployment limit of 30000 milliseconds');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test('resolves and advertises an administrator-configured timeout ceiling', () => {
    const maxTimeoutMs = resolveAttachedWorkspaceCommandTimeoutMax({
      limits: { maxCommandTimeoutMs: 120_000 },
    });
    const schema = buildAttachedWorkspaceBashSchema(maxTimeoutMs);

    expect(maxTimeoutMs).toBe(120_000);
    expect(schema).toMatchObject({
      properties: { timeoutMs: { type: 'integer', minimum: 1, maximum: 120_000 } },
    });
    expect(resolveAttachedWorkspaceCommandTimeoutMax()).toBe(30_000);
    expect(resolveAttachedWorkspaceCommandTimeoutMax(undefined, 90_000)).toBe(90_000);
    expect(
      resolveAttachedWorkspaceCommandTimeoutMax(
        { limits: { maxCommandTimeoutMs: 120_000 } },
        90_000,
      ),
    ).toBe(90_000);
    expect(
      resolveAttachedWorkspaceCommandTimeoutMax(
        { limits: { maxCommandTimeoutMs: 60_000 } },
        90_000,
      ),
    ).toBe(60_000);
  });

  test('uses the negotiated ceiling only for omitted detached background timeouts', async () => {
    const fetchImpl: CodeBridgeFetch = jest.fn(async () => commandResponse());
    const bashTool = createAttachedWorkspaceBashTool({
      baseUrl: 'https://code.example.com/v1',
      authHeaders: () => ({}),
      workspaceId: 'project-a',
      maxTimeoutMs: 90_000,
      fetchImpl,
    });

    await bashTool.invoke(
      { command: 'npm test' },
      { configurable: { [BACKGROUND_TOOL_INVOCATION_CONFIG_KEY]: true } },
    );
    await bashTool.invoke({ command: 'npm test' });

    const backgroundRequest = JSON.parse(String((fetchImpl as jest.Mock).mock.calls[0][1]?.body));
    const foregroundRequest = JSON.parse(String((fetchImpl as jest.Mock).mock.calls[1][1]?.body));
    expect(backgroundRequest).toMatchObject({ timeoutMs: 90_000 });
    expect(foregroundRequest).toMatchObject({ timeoutMs: 30_000 });
  });

  test('fits the command ceiling inside a configured total HTTP budget', () => {
    expect(
      resolveAttachedWorkspaceCommandTimeoutMax({
        limits: { maxCommandTimeoutMs: 80_000, maxRequestTimeoutMs: 90_000 },
      }),
    ).toBe(57_500);
    expect(
      resolveAttachedWorkspaceCommandTimeoutMax({
        limits: { maxCommandTimeoutMs: 50_000, maxRequestTimeoutMs: 90_000 },
      }),
    ).toBe(50_000);
    expect(
      resolveAttachedWorkspaceCommandTimeoutMax({
        limits: {
          maxCommandTimeoutMs: 80_000,
          maxRequestTimeoutMs: 90_000,
          minCommandAdmissionMs: 15_000,
        },
      }),
    ).toBe(65_000);
    expect(
      resolveAttachedWorkspaceCommandTimeoutMax({
        limits: {
          maxCommandTimeoutMs: 80_000,
          maxRequestTimeoutMs: 90_000,
          minCommandAdmissionMs: 1_000,
        },
      }),
    ).toBe(79_000);
    expect(
      resolveAttachedWorkspaceCommandTimeoutMax(
        { limits: { maxCommandTimeoutMs: 120_000, maxRequestTimeoutMs: 125_000 } },
        90_000,
      ),
    ).toBe(83_750);
    expect(
      resolveAttachedWorkspaceCommandTimeoutMax({ limits: { maxCommandTimeoutMs: 120_000 } }),
    ).toBe(120_000);
  });

  test('starts an omitted background timeout that the configured budget can carry', async () => {
    jest.spyOn(Date, 'now').mockReturnValue(1_000);
    const configSchema = { limits: { maxCommandTimeoutMs: 80_000, maxRequestTimeoutMs: 90_000 } };
    const fetchImpl: CodeBridgeFetch = jest.fn(async () => commandResponse());
    const bashTool = createAttachedWorkspaceBashTool({
      baseUrl: 'https://code.example.com/v1',
      authHeaders: () => ({}),
      workspaceId: 'project-a',
      maxTimeoutMs: resolveAttachedWorkspaceCommandTimeoutMax(configSchema),
      maxRequestTimeoutMs: resolveAttachedWorkspaceRequestTimeoutMs(configSchema),
      fetchImpl,
    });

    await bashTool.invoke(
      { command: 'npm test' },
      { configurable: { [BACKGROUND_TOOL_INVOCATION_CONFIG_KEY]: true } },
    );

    const [, init] = (fetchImpl as jest.Mock).mock.calls[0];
    expect(JSON.parse(String(init?.body))).toMatchObject({ timeoutMs: 57_500 });
    expect(init?.headers['X-LibreChat-Workspace-Queue-Wait-Ms']).toBe('22500');
    jest.restoreAllMocks();
  });

  test('reserves the configured admission allowance for an omitted background timeout', async () => {
    jest.spyOn(Date, 'now').mockReturnValue(1_000);
    const configSchema = {
      limits: {
        maxCommandTimeoutMs: 80_000,
        maxRequestTimeoutMs: 90_000,
        minCommandAdmissionMs: 15_000,
      },
    };
    const fetchImpl: CodeBridgeFetch = jest.fn(async () => commandResponse());
    const bashTool = createAttachedWorkspaceBashTool({
      baseUrl: 'https://code.example.com/v1',
      authHeaders: () => ({}),
      workspaceId: 'project-a',
      maxTimeoutMs: resolveAttachedWorkspaceCommandTimeoutMax(configSchema),
      maxRequestTimeoutMs: resolveAttachedWorkspaceRequestTimeoutMs(configSchema),
      minCommandAdmissionMs: configSchema.limits.minCommandAdmissionMs,
      fetchImpl,
    });

    expect(bashTool.schema).toMatchObject({
      properties: { timeoutMs: expect.objectContaining({ maximum: 65_000 }) },
    });
    await bashTool.invoke(
      { command: 'npm test' },
      { configurable: { [BACKGROUND_TOOL_INVOCATION_CONFIG_KEY]: true } },
    );
    const [, init] = (fetchImpl as jest.Mock).mock.calls[0];
    expect(JSON.parse(String(init?.body))).toMatchObject({ timeoutMs: 65_000 });
    expect(init?.headers['X-LibreChat-Workspace-Queue-Wait-Ms']).toBe('15000');
    await expect(
      bashTool.func({ command: 'npm test', timeoutMs: 80_000 }, undefined, {}),
    ).rejects.toThrow('deployment limit of 65000 milliseconds');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    jest.restoreAllMocks();
  });

  test('still dispatches at the smallest supported reserve after credential-signing time', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000);
    const fetchImpl: CodeBridgeFetch = jest.fn(async () => commandResponse());
    const bashTool = createAttachedWorkspaceBashTool({
      baseUrl: 'https://code.example.com/v1',
      authHeaders: () => {
        now.mockReturnValue(1_200);
        return {};
      },
      workspaceId: 'project-a',
      maxTimeoutMs: 80_000,
      maxRequestTimeoutMs: 90_000,
      minCommandAdmissionMs: 1_000,
      fetchImpl,
    });

    await bashTool.invoke(
      { command: 'npm test' },
      { configurable: { [BACKGROUND_TOOL_INVOCATION_CONFIG_KEY]: true } },
    );
    const [, init] = (fetchImpl as jest.Mock).mock.calls[0];
    expect(JSON.parse(String(init?.body))).toMatchObject({ timeoutMs: 79_000 });
    expect(init?.headers['X-LibreChat-Workspace-Queue-Wait-Ms']).toBe('800');
    jest.restoreAllMocks();
  });

  test('advertises and enforces only the timeout that fits when given both limits directly', async () => {
    const fetchImpl: CodeBridgeFetch = jest.fn(async () => commandResponse());
    const bashTool = createAttachedWorkspaceBashTool({
      baseUrl: 'https://code.example.com/v1',
      authHeaders: () => ({}),
      workspaceId: 'project-a',
      maxTimeoutMs: 80_000,
      maxRequestTimeoutMs: 90_000,
      fetchImpl,
    });

    expect(bashTool.schema).toMatchObject({
      properties: { timeoutMs: expect.objectContaining({ maximum: 57_500 }) },
    });
    await expect(
      bashTool.func({ command: 'npm test', timeoutMs: 80_000 }, undefined, {}),
    ).rejects.toThrow('deployment limit of 57500 milliseconds');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test('resolves the administrator-configured retry horizon', () => {
    expect(resolveAttachedWorkspaceQueueWaitMs()).toBe(5 * 60_000);
    expect(resolveAttachedWorkspaceQueueWaitMs({ limits: { maxQueueWaitMs: 30_000 } })).toBe(
      30_000,
    );
    expect(resolveAttachedWorkspaceQueueWaitMs({ limits: { maxQueueWaitMs: 0 } })).toBe(0);
    expect(resolveAttachedWorkspaceQueueWaitMs({ limits: { maxQueueWaitMs: 10 * 60_000 } })).toBe(
      5 * 60_000,
    );
  });

  test('opts Bash into a verified HTTP limit without changing execution or disabling the initial attempt', async () => {
    jest.spyOn(Date, 'now').mockReturnValue(1_000);
    expect(resolveAttachedWorkspaceRequestTimeoutMs()).toBeUndefined();
    expect(
      resolveAttachedWorkspaceRequestTimeoutMs({ limits: { maxRequestTimeoutMs: 125_000 } }),
    ).toBe(125_000);
    expect(
      resolveAttachedWorkspaceRequestTimeoutMs({ limits: { maxRequestTimeoutMs: 610_001 } }),
    ).toBeUndefined();
    const fetchImpl: CodeBridgeFetch = jest.fn(async () => commandResponse());
    const bashTool = createAttachedWorkspaceBashTool({
      baseUrl: 'https://code.example.com/v1',
      authHeaders: () => ({}),
      workspaceId: 'project-a',
      maxTimeoutMs: 90_000,
      maxQueueWaitMs: 0,
      maxRequestTimeoutMs: 125_000,
      minCommandAdmissionMs: 10_000,
      fetchImpl,
    });

    await bashTool.func({ command: 'sleep 90', timeoutMs: 90_000 }, undefined, {});
    await bashTool.func({ command: 'pwd' }, undefined, {});

    const [, long] = (fetchImpl as jest.Mock).mock.calls[0];
    const [, short] = (fetchImpl as jest.Mock).mock.calls[1];
    expect(JSON.parse(long.body).timeoutMs).toBe(90_000);
    expect(JSON.parse(short.body).timeoutMs).toBe(30_000);
    expect(long.headers['X-LibreChat-Workspace-Queue-Wait-Ms']).toBe('25000');
    expect(short.headers['X-LibreChat-Workspace-Queue-Wait-Ms']).toBe('85000');
  });

  test('lowers the omitted timeout when the deployment ceiling is below 30 seconds', async () => {
    const fetchImpl: CodeBridgeFetch = jest.fn(async () => commandResponse());
    const bashTool = createAttachedWorkspaceBashTool({
      baseUrl: 'https://code.example.com/v1',
      authHeaders: () => ({}),
      workspaceId: 'project-a',
      maxTimeoutMs: 5_000,
      fetchImpl,
    });

    await bashTool.invoke({ command: 'npm test' });

    const request = JSON.parse(String((fetchImpl as jest.Mock).mock.calls[0][1]?.body));
    expect(request).toMatchObject({ timeoutMs: 5_000 });
    expect(buildAttachedWorkspaceBashSchema(5_000)).toMatchObject({
      properties: {
        timeoutMs: expect.objectContaining({
          maximum: 5_000,
          description: expect.stringContaining('Defaults to 5000'),
        }),
      },
    });
  });

  test.each([0, 300_001, 1.5])('rejects an invalid execution timeout of %p', async (timeoutMs) => {
    const fetchImpl: CodeBridgeFetch = jest.fn(async () => commandResponse());
    const bashTool = createAttachedWorkspaceBashTool({
      baseUrl: 'https://code.example.com/v1',
      authHeaders: () => ({}),
      workspaceId: 'project-a',
      fetchImpl,
    });

    await expect(bashTool.invoke({ command: 'npm test', timeoutMs })).rejects.toThrow();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test('validates and invokes commands through the LangChain tool runtime', async () => {
    const fetchImpl: CodeBridgeFetch = jest.fn(async () => commandResponse());
    const bashTool = createAttachedWorkspaceBashTool({
      baseUrl: 'https://code.example.com/v1',
      authHeaders: () => ({}),
      workspaceId: 'project-a',
      fetchImpl,
    });

    await expect(bashTool.invoke({ command: 'pwd' })).resolves.toBeDefined();

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(
      Object.getOwnPropertyDescriptor(ATTACHED_WORKSPACE_BASH_SCHEMA, '__absolute_uri__'),
    ).toBeUndefined();
  });

  test('aborts an in-flight command without poisoning subsequent workspace reuse', async () => {
    let requestCount = 0;
    let markRequestStarted!: () => void;
    const requestStarted = new Promise<void>((resolve) => {
      markRequestStarted = resolve;
    });
    const fetchImpl: CodeBridgeFetch = jest.fn(async (_url, init) => {
      requestCount += 1;
      if (requestCount > 1) {
        return commandResponse({ stdout: 'reused\n' });
      }
      markRequestStarted();
      return await new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal as AbortSignal;
        if (signal.aborted) {
          reject(signal.reason);
          return;
        }
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    });
    const bashTool = createAttachedWorkspaceBashTool({
      baseUrl: 'https://code.example.com/v1',
      authHeaders: () => ({}),
      workspaceId: 'project-a',
      fetchImpl,
    });
    const controller = new AbortController();

    const cancelled = bashTool.invoke({ command: 'sleep 30' }, { signal: controller.signal });
    await requestStarted;
    controller.abort();

    await expect(cancelled).rejects.toThrow('Aborted');
    await expect(bashTool.invoke({ command: 'pwd' })).resolves.toBe(
      '[starting directory: "workspace/"]\nstdout:\nreused\n\n[exit code: 0]',
    );
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  test('preserves legacy positional args without interpolating shell metacharacters', async () => {
    const fetchImpl: CodeBridgeFetch = jest.fn(async () => commandResponse());
    const bashTool = createAttachedWorkspaceBashTool({
      baseUrl: 'https://code.example.com/v1',
      authHeaders: () => ({}),
      workspaceId: 'project-a',
      fetchImpl,
    });

    await bashTool.func({ command: 'printf "%s" "$1"', args: ["a'b; echo unsafe"] }, undefined, {});

    const request = JSON.parse(String((fetchImpl as jest.Mock).mock.calls[0][1]?.body));
    expect(request.command).toBe(`bash -c 'printf "%s" "$1"' -- 'a'"'"'b; echo unsafe'`);
  });

  test('injects the configured agent Git identity without writing machine Git configuration', async () => {
    const fetchImpl: CodeBridgeFetch = jest.fn(async () => commandResponse());
    const bashTool = createAttachedWorkspaceBashTool({
      baseUrl: 'https://code.example.com/v1',
      authHeaders: () => ({}),
      workspaceId: 'project-a',
      gitIdentity: { name: "Agent O'Brien", email: 'agent@example.com' },
      fetchImpl,
    });

    await bashTool.func({ command: 'git commit -m "Implement feature"' }, undefined, {});

    const request = JSON.parse(String((fetchImpl as jest.Mock).mock.calls[0][1]?.body));
    expect(request.command).toBe(
      `export GIT_AUTHOR_NAME='Agent O'"'"'Brien' GIT_AUTHOR_EMAIL='agent@example.com' GIT_COMMITTER_NAME='Agent O'"'"'Brien' GIT_COMMITTER_EMAIL='agent@example.com'; git commit -m "Implement feature"`,
    );
    expect(request.command).not.toContain('git config');
  });

  test('reports the requested timeout and effective retry ceiling after HTTP-budget clamping', async () => {
    const fetchImpl: CodeBridgeFetch = jest.fn(async () =>
      commandResponse({ exitCode: null, timedOut: true, stdout: 'partial work', stderr: '' }),
    );
    const bashTool = createAttachedWorkspaceBashTool({
      baseUrl: 'https://code.example.com/v1',
      authHeaders: () => ({}),
      workspaceId: 'project-a',
      defaultTimeoutMs: 60_000,
      maxTimeoutMs: 80_000,
      maxRequestTimeoutMs: 90_000,
      fetchImpl,
    });
    const [content] = await bashTool.func(
      { command: 'npm test', timeoutMs: 10_000 },
      undefined,
      {},
    );
    expect(content).toContain('partial work');
    expect(content).toContain('[starting directory: "workspace/"]');
    expect(content).toContain('timeoutMs: 10000');
    expect(content).toContain('up to 57500 milliseconds');
    expect(content).not.toContain('up to 80000');
    expect(content).toContain('partial side effects');
  });

  test('reports termination, timeouts, and truncation without hiding stderr', async () => {
    const fetchImpl: CodeBridgeFetch = jest.fn(async () =>
      commandResponse({
        exitCode: null,
        signal: 'SIGKILL',
        stdout: '',
        stderr: 'deadline reached',
        truncated: true,
        timedOut: true,
      }),
    );
    const bashTool = createAttachedWorkspaceBashTool({
      baseUrl: 'https://code.example.com/v1',
      authHeaders: () => ({}),
      workspaceId: 'project-a',
      fetchImpl,
    });

    await expect(bashTool.func({ command: 'sleep 60' }, undefined, {})).resolves.toEqual([
      '[starting directory: "workspace/"]\nstderr:\ndeadline reached\n[terminated by SIGKILL][timed out][output truncated]\nCommand reached timeoutMs: 30000. Before retrying, check for partial side effects. Set timeoutMs explicitly up to 30000 milliseconds, or use run_in_background: true if available. Background execution uses the same timeout ceiling.',
      {},
    ]);
  });
});

describe('attached command admission configuration', () => {
  test('bounds the advertised command ceiling by the shorter overall run budget', () => {
    expect(
      resolveAttachedWorkspaceCommandTimeoutMax({
        limits: {
          maxCommandTimeoutMs: 100_000,
          maxRequestTimeoutMs: 100_000,
          maxRunTimeoutMs: 65_000,
        },
      }),
    ).toBe(38_750);
  });

  test('passes separate run and retry policies through the actual tool invocation', async () => {
    const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now());
    try {
      const admission = {
        queueWaitMs: 60_000,
        initialDelayMs: 1_000,
        maxDelayMs: 30_000,
        multiplier: 2,
        jitterRatio: 0.2,
      };
      const fetchImpl = jest.fn<ReturnType<CodeBridgeFetch>, Parameters<CodeBridgeFetch>>(
        async () =>
          new Response(
            JSON.stringify({
              protocolVersion: 1,
              operation: 'execute_command',
              workspaceId: 'primary',
              exitCode: 0,
              stdout: 'ready',
              stderr: '',
              timedOut: false,
              truncated: false,
            }),
          ),
      );
      const bash = createAttachedWorkspaceBashTool({
        baseUrl: 'https://code.example/v1',
        authHeaders: () => ({}),
        workspaceId: 'primary',
        fetchImpl,
        maxRequestTimeoutMs: 100_000,
        maxRunTimeoutMs: 180_000,
        admission,
      });
      await bash.invoke({ command: 'echo ready' });
      expect(
        new Headers(fetchImpl.mock.calls[0][1]?.headers).get('X-LibreChat-Workspace-Queue-Wait-Ms'),
      ).toBe('60000');
    } finally {
      clock.mockRestore();
    }
  });
});

describe('attached command queue window under a run budget', () => {
  /** Demo shape: durable admission, a 210 s command ceiling, and a 240 s (later 330 s) run budget. */
  const durable = {
    durableRequests: true,
    initialDelayMs: 1000,
    maxDelayMs: 30000,
    multiplier: 1,
    jitterRatio: 0,
  };

  async function submitBackground(limits: {
    maxRunTimeoutMs: number;
    minCommandAdmissionMs?: number;
  }): Promise<{ timeoutMs: number; queueWaitMs: number }> {
    const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now());
    const fetchImpl = jest.fn().mockImplementation(async (url, init) => {
      if (String(url).endsWith('/capabilities'))
        return new Response(JSON.stringify({ durableWorkspaceRequests: 1 }));
      return new Response(
        JSON.stringify({
          requestId: init.headers['X-LibreChat-Workspace-Request-Id'],
          state: 'completed',
          result: {
            protocolVersion: 1,
            operation: 'execute_command',
            workspaceId: 'primary',
            exitCode: 0,
            stdout: 'ready',
            stderr: '',
            timedOut: false,
            truncated: false,
          },
        }),
        { status: 202 },
      );
    });
    try {
      const bash = createAttachedWorkspaceBashTool({
        baseUrl: 'https://code.example/v1',
        workspaceId: 'primary',
        authHeaders: () => ({}),
        maxTimeoutMs: 210_000,
        ...limits,
        admission: durable,
        fetchImpl,
      });
      await bash.invoke(
        { command: 'npm test' },
        { configurable: { [BACKGROUND_TOOL_INVOCATION_CONFIG_KEY]: true } },
      );
      const [, init] = fetchImpl.mock.calls[1];
      return {
        timeoutMs: JSON.parse(init.body).timeoutMs,
        queueWaitMs: Number(init.headers['X-LibreChat-Workspace-Queue-Wait-Ms']),
      };
    } finally {
      clock.mockRestore();
    }
  }

  test('the former fixed 10 s reserve left the demo config an 18 s queue window', async () => {
    await expect(
      submitBackground({ maxRunTimeoutMs: 240_000, minCommandAdmissionMs: 10_000 }),
    ).resolves.toEqual({ timeoutMs: 210_000, queueWaitMs: 18_000 });
  });

  test('the derived reserve lowers the demo ceiling to keep a 54 s queue window', async () => {
    await expect(submitBackground({ maxRunTimeoutMs: 240_000 })).resolves.toEqual({
      timeoutMs: 170_000,
      queueWaitMs: 54_000,
    });
  });

  test('the stopgap run budget already fits the ceiling and keeps its 99 s window', async () => {
    await expect(submitBackground({ maxRunTimeoutMs: 330_000 })).resolves.toEqual({
      timeoutMs: 210_000,
      queueWaitMs: 99_000,
    });
  });

  test.each([
    [{ maxCommandTimeoutMs: 210_000, maxRunTimeoutMs: 240_000 }, 170_000],
    [{ maxCommandTimeoutMs: 210_000, maxRunTimeoutMs: 330_000 }, 210_000],
    [
      { maxCommandTimeoutMs: 210_000, maxRunTimeoutMs: 240_000, minCommandAdmissionMs: 10_000 },
      210_000,
    ],
    [{ maxCommandTimeoutMs: 210_000 }, 210_000],
  ])('advertises the fitted ceiling for %j', (limits, ceiling) => {
    expect(
      resolveAttachedWorkspaceCommandTimeoutMax({
        admission: durable,
        limits,
      }),
    ).toBe(ceiling);
  });
});

describe('durable Bash capability fallback', () => {
  test.each([404, 0])(
    'omitted background timeout remains executable when durability is unsupported (%s)',
    async (unsupported) => {
      const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now());
      try {
        const fetchImpl = jest
          .fn()
          .mockResolvedValueOnce(
            unsupported === 404
              ? new Response('{}', { status: 404 })
              : new Response(JSON.stringify({ durableWorkspaceRequests: 0 })),
          )
          .mockResolvedValueOnce(
            new Response(
              JSON.stringify({
                protocolVersion: 1,
                operation: 'execute_command',
                workspaceId: 'primary',
                exitCode: 0,
                stdout: 'ready',
                stderr: '',
                timedOut: false,
                truncated: false,
              }),
            ),
          );
        const bash = createAttachedWorkspaceBashTool({
          baseUrl: 'https://code.example/v1',
          workspaceId: 'primary',
          authHeaders: () => ({}),
          maxTimeoutMs: 70000,
          maxRequestTimeoutMs: 60000,
          admission: {
            durableRequests: true,
            initialDelayMs: 1000,
            maxDelayMs: 30000,
            multiplier: 1,
            jitterRatio: 0,
          },
          fetchImpl,
        });
        expect(
          await bash.invoke(
            { command: 'echo ready' },
            { configurable: { [BACKGROUND_TOOL_INVOCATION_CONFIG_KEY]: true } },
          ),
        ).toContain('ready');
        expect(JSON.parse(fetchImpl.mock.calls[1][1].body).timeoutMs).toBe(35000);
      } finally {
        clock.mockRestore();
      }
    },
  );
});

test('confirmed durable support keeps the larger omitted background budget executable', async () => {
  let id: string | undefined;
  const fetchImpl = jest.fn().mockImplementation(async (url, init) => {
    if (String(url).endsWith('/capabilities'))
      return new Response(JSON.stringify({ durableWorkspaceRequests: 1 }));
    id = init.headers['X-LibreChat-Workspace-Request-Id'];
    return new Response(
      JSON.stringify({
        requestId: id,
        state: 'completed',
        result: {
          protocolVersion: 1,
          operation: 'execute_command',
          workspaceId: 'primary',
          exitCode: 0,
          stdout: 'ready',
          stderr: '',
          timedOut: false,
          truncated: false,
        },
      }),
      { status: 202 },
    );
  });
  const bash = createAttachedWorkspaceBashTool({
    baseUrl: 'https://code.example/v1',
    workspaceId: 'primary',
    authHeaders: () => ({}),
    maxTimeoutMs: 70000,
    maxRequestTimeoutMs: 60000,
    admission: {
      durableRequests: true,
      initialDelayMs: 1000,
      maxDelayMs: 30000,
      multiplier: 1,
      jitterRatio: 0,
    },
    fetchImpl,
  });
  expect(
    await bash.invoke(
      { command: 'echo ready' },
      { configurable: { [BACKGROUND_TOOL_INVOCATION_CONFIG_KEY]: true } },
    ),
  ).toContain('ready');
  expect(JSON.parse(fetchImpl.mock.calls[1][1].body).timeoutMs).toBe(70000);
});

test('explicit timeouts are never silently lowered after unsupported capability discovery', async () => {
  const fetchImpl = jest.fn().mockResolvedValueOnce(new Response('{}', { status: 404 }));
  const bash = createAttachedWorkspaceBashTool({
    baseUrl: 'https://code.example/v1',
    workspaceId: 'primary',
    authHeaders: () => ({}),
    maxTimeoutMs: 70000,
    maxRequestTimeoutMs: 60000,
    admission: {
      durableRequests: true,
      initialDelayMs: 1000,
      maxDelayMs: 30000,
      multiplier: 1,
      jitterRatio: 0,
    },
    fetchImpl,
  });
  await expect(bash.invoke({ command: 'echo ready', timeoutMs: 70000 })).rejects.toThrow(
    'cannot fit',
  );
  expect(fetchImpl).toHaveBeenCalledTimes(1);
});

test('configured foreground defaults also fit synchronous fallback instead of failing before dispatch', async () => {
  const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now());
  try {
    const fetchImpl = jest
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ durableWorkspaceRequests: 0 })))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            protocolVersion: 1,
            operation: 'execute_command',
            workspaceId: 'primary',
            exitCode: 0,
            stdout: 'ready',
            stderr: '',
            timedOut: false,
            truncated: false,
          }),
        ),
      );
    const bash = createAttachedWorkspaceBashTool({
      baseUrl: 'https://code.example/v1',
      workspaceId: 'primary',
      authHeaders: () => ({}),
      maxTimeoutMs: 70000,
      defaultTimeoutMs: 60000,
      maxRequestTimeoutMs: 60000,
      admission: {
        durableRequests: true,
        initialDelayMs: 1000,
        maxDelayMs: 30000,
        multiplier: 1,
        jitterRatio: 0,
      },
      fetchImpl,
    });
    expect(await bash.invoke({ command: 'echo ready' })).toContain('ready');
    expect(JSON.parse(fetchImpl.mock.calls[1][1].body).timeoutMs).toBe(35000);
  } finally {
    clock.mockRestore();
  }
});

test('synchronous fallback timeout diagnostics report the budget actually selected', async () => {
  const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now());
  try {
    const fetchImpl = jest
      .fn()
      .mockResolvedValueOnce(new Response('{}', { status: 404 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            protocolVersion: 1,
            operation: 'execute_command',
            workspaceId: 'primary',
            exitCode: null,
            stdout: 'partial',
            stderr: '',
            timedOut: true,
            truncated: false,
          }),
        ),
      );
    const bash = createAttachedWorkspaceBashTool({
      baseUrl: 'https://code.example/v1',
      workspaceId: 'primary',
      authHeaders: () => ({}),
      maxTimeoutMs: 70000,
      maxRequestTimeoutMs: 60000,
      admission: {
        durableRequests: true,
        initialDelayMs: 1000,
        maxDelayMs: 30000,
        multiplier: 1,
        jitterRatio: 0,
      },
      fetchImpl,
    });
    const content = await bash.invoke(
      { command: 'echo ready' },
      { configurable: { [BACKGROUND_TOOL_INVOCATION_CONFIG_KEY]: true } },
    );
    expect(content).toContain('timeoutMs: 35000');
    expect(content).toContain('up to 35000 milliseconds');
    expect(content).not.toContain('up to 70000');
  } finally {
    clock.mockRestore();
  }
});

test.each([404, 0])(
  'fallback reserves discovery and refreshed-credential time before selecting an omitted timeout (%s)',
  async (unsupported) => {
    let now = Date.now();
    const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
    let minted = 0;
    const authHeaders = jest.fn(async () => {
      if (++minted === 2) now += 2000;
      return {};
    });
    const fetchImpl = jest
      .fn()
      .mockImplementationOnce(async () => {
        now += 9500;
        return unsupported === 404
          ? new Response('{}', { status: 404 })
          : new Response(JSON.stringify({ durableWorkspaceRequests: 0 }));
      })
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            protocolVersion: 1,
            operation: 'execute_command',
            workspaceId: 'primary',
            exitCode: 0,
            stdout: 'ready',
            stderr: '',
            timedOut: false,
            truncated: false,
          }),
        ),
      );
    const bash = createAttachedWorkspaceBashTool({
      baseUrl: 'https://code.example/v1',
      workspaceId: 'primary',
      authHeaders,
      maxTimeoutMs: 70000,
      maxRequestTimeoutMs: 60000,
      admission: {
        durableRequests: true,
        initialDelayMs: 1000,
        maxDelayMs: 30000,
        multiplier: 1,
        jitterRatio: 0,
      },
      fetchImpl,
    });
    try {
      expect(
        await bash.invoke(
          { command: 'echo ready' },
          { configurable: { [BACKGROUND_TOOL_INVOCATION_CONFIG_KEY]: true } },
        ),
      ).toContain('ready');
      const post = fetchImpl.mock.calls[1][1];
      expect(JSON.parse(post.body).timeoutMs).toBe(26375);
      expect(Number(post.headers['X-LibreChat-Workspace-Queue-Wait-Ms'])).toBe(12125);
    } finally {
      clock.mockRestore();
    }
  },
);

test('durable workspace support cannot enlarge synchronous programmatic SDK budgets', () => {
  const config = {
    admission: {
      durableRequests: true,
      initialDelayMs: 1000,
      maxDelayMs: 30000,
      multiplier: 1,
      jitterRatio: 0,
    },
    limits: {
      defaultCommandTimeoutMs: 30000,
      maxCommandTimeoutMs: 80000,
      maxRequestTimeoutMs: 65000,
    },
  };
  expect(resolveAttachedWorkspaceCommandTimeoutMax(config)).toBe(80000);
  expect(resolveAttachedWorkspaceProgrammaticTimeout(config)).toBe(38750);
});

test('credential time legitimately reduces synchronous queue allowance below the configured ceiling', async () => {
  let now = Date.now();
  const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
  const authHeaders = jest.fn(async () => {
    now++;
    return {};
  });
  const fetchImpl = jest.fn().mockResolvedValue(commandResponse({ workspaceId: 'primary' }));
  const bash = createAttachedWorkspaceBashTool({
    baseUrl: 'https://code.example/v1',
    workspaceId: 'primary',
    authHeaders,
    maxRequestTimeoutMs: 100000,
    maxRunTimeoutMs: 180000,
    admission: {
      queueWaitMs: 60000,
      initialDelayMs: 1000,
      maxDelayMs: 30000,
      multiplier: 2,
      jitterRatio: 0.2,
    },
    fetchImpl,
  });
  try {
    await bash.invoke({ command: 'echo ready' });
    expect(
      Number(
        new Headers(fetchImpl.mock.calls[0][1].headers).get('X-LibreChat-Workspace-Queue-Wait-Ms'),
      ),
    ).toBe(59999);
  } finally {
    clock.mockRestore();
  }
});

test('fallback refuses dispatch when discovery consumes the minimum execution and admission reserve', async () => {
  let now = Date.now();
  const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
  const fetchImpl = jest.fn().mockImplementation(async () => {
    now += 9500;
    return new Response('{}', { status: 404 });
  });
  const bash = createAttachedWorkspaceBashTool({
    baseUrl: 'https://code.example/v1',
    workspaceId: 'primary',
    authHeaders: () => ({}),
    maxTimeoutMs: 30000,
    maxRequestTimeoutMs: 29000,
    minCommandAdmissionMs: 10000,
    admission: {
      durableRequests: true,
      initialDelayMs: 1000,
      maxDelayMs: 30000,
      multiplier: 1,
      jitterRatio: 0,
    },
    fetchImpl,
  });
  try {
    await expect(bash.invoke({ command: 'echo ready' })).rejects.toThrow('cannot fit');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  } finally {
    clock.mockRestore();
  }
});

test('custom minimum admission and earlier run ceilings bound fallback selection after discovery', async () => {
  let now = Date.now();
  const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
  const fetchImpl = jest
    .fn()
    .mockImplementationOnce(async () => {
      now += 9500;
      return new Response(JSON.stringify({ durableWorkspaceRequests: 0 }));
    })
    .mockResolvedValueOnce(commandResponse({ workspaceId: 'primary' }));
  const bash = createAttachedWorkspaceBashTool({
    baseUrl: 'https://code.example/v1',
    workspaceId: 'primary',
    authHeaders: () => ({}),
    maxTimeoutMs: 70000,
    maxRequestTimeoutMs: 60000,
    maxRunTimeoutMs: 50000,
    minCommandAdmissionMs: 5000,
    admission: {
      durableRequests: true,
      initialDelayMs: 1000,
      maxDelayMs: 30000,
      multiplier: 1,
      jitterRatio: 0,
    },
    fetchImpl,
  });
  try {
    await bash.invoke(
      { command: 'echo ready' },
      { configurable: { [BACKGROUND_TOOL_INVOCATION_CONFIG_KEY]: true } },
    );
    expect(JSON.parse(fetchImpl.mock.calls[1][1].body).timeoutMs).toBe(25500);
    expect(
      Number(
        new Headers(fetchImpl.mock.calls[1][1].headers).get('X-LibreChat-Workspace-Queue-Wait-Ms'),
      ),
    ).toBe(5000);
  } finally {
    clock.mockRestore();
  }
});

test('retrying synchronous fallback recalculates the executable default without extending the run', async () => {
  let now = Date.now();
  const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
  const fetchImpl = jest
    .fn()
    .mockResolvedValueOnce(new Response('{}', { status: 404 }))
    .mockImplementationOnce(async () => {
      now += 5000;
      return new Response(JSON.stringify({ code: 'WORKSPACE_QUEUE_TIMEOUT' }), {
        status: 503,
        headers: { 'Retry-After': '0' },
      });
    })
    .mockResolvedValueOnce(commandResponse({ workspaceId: 'primary' }));
  const bash = createAttachedWorkspaceBashTool({
    baseUrl: 'https://code.example/v1',
    workspaceId: 'primary',
    authHeaders: () => ({}),
    maxTimeoutMs: 70000,
    maxRequestTimeoutMs: 60000,
    admission: {
      durableRequests: true,
      initialDelayMs: 1000,
      maxDelayMs: 30000,
      multiplier: 1,
      jitterRatio: 0,
    },
    fetchImpl,
  });
  try {
    await bash.invoke(
      { command: 'echo ready' },
      { configurable: { [BACKGROUND_TOOL_INVOCATION_CONFIG_KEY]: true } },
    );
    expect(
      fetchImpl.mock.calls.slice(1).map(([, init]) => JSON.parse(init.body).timeoutMs),
    ).toEqual([35000, 31250]);
    expect(
      fetchImpl.mock.calls
        .slice(1)
        .map(([, init]) =>
          Number(new Headers(init.headers).get('X-LibreChat-Workspace-Queue-Wait-Ms')),
        ),
    ).toEqual([15000, 13750]);
  } finally {
    clock.mockRestore();
  }
});

test('the programmatic SDK receives the bounded ceiling and default even when workspace durability is enabled', () => {
  const tool = createContextProgrammaticBashTool(() => ({}), {
    baseUrl: 'https://code.example/v1',
    codeSessionKey: 'execute_code:attached',
    executionProfile: 'stateful',
    environmentType: 'attached',
    statefulSessions: true,
    codeEnvironmentConfigSchema: {
      admission: {
        durableRequests: true,
        initialDelayMs: 1000,
        maxDelayMs: 30000,
        multiplier: 1,
        jitterRatio: 0,
      },
      limits: {
        defaultCommandTimeoutMs: 60000,
        maxCommandTimeoutMs: 80000,
        maxRequestTimeoutMs: 65000,
      },
    },
  });
  const schema = tool.schema as ReturnType<typeof createBashProgrammaticToolCallingSchema>;
  expect(schema.properties.timeout.default).toBe(38750);
  expect(schema.properties.timeout.description).toContain('cap: 38750 milliseconds');
});

describe('the secrets of an agent for a command', () => {
  const form = (id: string) => ({ version: 1 as const, senderKey: id, nonce: 'n', data: 'd' });
  const sent = (fetchImpl: jest.Mock): WorkspaceExecuteCommandRequest[] =>
    fetchImpl.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
  const refused = () =>
    Response.json({ error: 'Command secrets', code: 'SECRETS_UNAVAILABLE' }, { status: 409 });
  const createBash = (
    fetchImpl: jest.Mock,
    sealSecrets: Parameters<typeof createAttachedWorkspaceBashTool>[0]['sealSecrets'],
  ) =>
    createAttachedWorkspaceBashTool({
      baseUrl: 'https://code.example.com/v1',
      authHeaders: () => ({}),
      workspaceId: 'project-a',
      linkedWorktrees: true,
      fetchImpl,
      sealSecrets,
    });

  test('are sealed for the command as it is sent to its lane', async () => {
    const fetchImpl = jest.fn(async () => commandResponse());
    const sealSecrets = jest.fn(async () => ({ sealed: form('one'), own: [], unavailable: [] }));
    const output = await createBash(fetchImpl, sealSecrets).invoke({
      command: 'npm test',
      cwd: '.worktrees/fix-a/packages',
    });
    expect(sealSecrets).toHaveBeenCalledWith(
      expect.objectContaining({ worktree: 'fix-a', cwd: 'packages', command: 'npm test' }),
      { requestId: expect.stringMatching(/^[a-z0-9-]{36}$/), bypassCache: undefined },
    );
    expect(sent(fetchImpl)).toEqual([expect.objectContaining({ secrets: form('one') })]);
    expect(output).toMatch(/\[exit code: 0\]$/);
  });

  test('leave a command without any as it was', async () => {
    const fetchImpl = jest.fn(async () => commandResponse());
    const none = async () => ({ sealed: null, own: [], unavailable: [] });
    await createBash(fetchImpl, none).invoke({ command: 'ls' });
    await createBash(fetchImpl, undefined).invoke({ command: 'ls' });
    for (const request of sent(fetchImpl)) expect(request).not.toHaveProperty('secrets');
  });

  test('are sealed once more, under a new id and a fresh key, after the worker restarted', async () => {
    const fetchImpl = jest
      .fn()
      .mockResolvedValueOnce(refused())
      .mockResolvedValueOnce(commandResponse({ stdout: 'done' }));
    const sealSecrets = jest
      .fn()
      .mockResolvedValueOnce({ sealed: form('old'), own: [], unavailable: [] })
      .mockResolvedValueOnce({ sealed: form('new'), own: [], unavailable: [] });
    const bash = createBash(fetchImpl, sealSecrets);
    await expect(bash.invoke({ command: 'npm test' })).resolves.toContain('done');
    expect(sent(fetchImpl).map(({ secrets }) => secrets?.senderKey)).toEqual(['old', 'new']);
    const [[, first], [, second]] = sealSecrets.mock.calls;
    expect(second.bypassCache).toBe(true);
    expect(second.requestId).not.toBe(first.requestId);

    fetchImpl.mockImplementation(async () => refused());
    sealSecrets.mockResolvedValue({ sealed: form('x'), own: [], unavailable: [] });
    fetchImpl.mockClear();
    await expect(bash.invoke({ command: 'npm test' })).rejects.toThrow('SECRETS_UNAVAILABLE');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  test('are named after the verdict where the command did without them', async () => {
    const answer = { sealed: null, own: ['SHOP_TOKEN', 'CRM_KEY'], unavailable: ['OLD_KEY'] };
    const run = async (command: string, result: Record<string, unknown>) => {
      const fetchImpl = jest.fn(async () => commandResponse(result));
      return parseCommandOutput(
        await createBash(fetchImpl, async () => answer).invoke({ command }),
      );
    };
    const stderr = 'Error: SHOP_TOKEN is not set, and neither is OLD_KEY';
    expect(await run('npm run deploy', { exitCode: 1, stderr })).toMatchObject({
      exitCode: 1,
      ownSecrets: ['SHOP_TOKEN'],
      trailer: expect.stringContaining('[secrets not available: OLD_KEY.'),
    });
    const stdout = "KeyError: 'CRM_KEY'";
    expect((await run('python a.py | tail', { stdout }))?.ownSecrets).toEqual(['CRM_KEY']);
    for (const command of ['curl -H "X-Key: $CRM_KEY" x', 'echo "${CRM_KEY}"']) {
      expect((await run(command, {}))?.ownSecrets).toEqual(['CRM_KEY']);
    }
  });

  test.each([
    ['a search without a match', 'grep -rn needle src', { exitCode: 1 }],
    ['a failing test', 'npm test', { exitCode: 1, stdout: '1 failed', stderr: 'expected 2' }],
    ['a longer name', 'echo $MY_SHOP_TOKEN', { exitCode: 1, stderr: 'CRM_KEYS and OLD_KEY2' }],
    ['a command that needs none', 'ls', { exitCode: 0 }],
  ])('are not named for %s', async (_name, command, result) => {
    const answer = { sealed: null, own: ['SHOP_TOKEN', 'CRM_KEY'], unavailable: ['OLD_KEY'] };
    const fetchImpl = jest.fn(async () => commandResponse(result));
    const output = await createBash(fetchImpl, async () => answer).invoke({ command });
    const parsed = parseCommandOutput(output);
    expect(parsed?.trailer).toBe(`[exit code: ${result.exitCode}]`);
    expect(parsed?.ownSecrets ?? []).toEqual([]);
  });

  test('are described by name and host, or as unusable on this computer', () => {
    const names = [{ name: 'SHOP_TOKEN', hosts: ['api.example.com', 'eu.example.com'] }];
    const describeWith = (secrets?: Parameters<typeof buildAttachedWorkspaceBashDescription>[4]) =>
      buildAttachedWorkspaceBashDescription(false, undefined, false, false, secrets);
    expect(describeWith({ names, supported: true })).toContain(
      '- $SHOP_TOKEN: api.example.com, eu.example.com',
    );
    const unusable = 'cannot use: SHOP_TOKEN. Commands run without them.';
    const outdated = describeWith({ names, supported: false });
    expect(outdated).toContain(unusable);
    expect(outdated).toContain('@librechat/code on that computer is older than 0.2.0');
    expect(outdated).toContain('older than v1.29.12, which only an admin can update');
    expect(outdated).toContain('then `lc-code access` with your level');
    const disabled = describeWith({ names, supported: false, disabled: true });
    expect(disabled.endsWith(unusable)).toBe(true);
    for (const supported of [true, false]) {
      expect(describeWith({ names: [], supported })).toBe(describeWith());
      expect(describeWith({ supported })).toBe(describeWith());
    }
  });
});

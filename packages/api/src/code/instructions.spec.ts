import { createHash } from 'node:crypto';
import { logger } from '@librechat/data-schemas';
import type { RepositoryInstructionMode } from 'librechat-data-provider';
import type { RepositoryInstructionLoader, RepositoryInstructionReadParams } from './instructions';
import type { CodeExecutionContext } from '~/agents/execution';
import {
  renderRepositoryInstructions,
  createRepositoryInstructionLoader,
  createRepositoryInstructionSource,
  createRepositoryInstructionPrefetch,
} from './instructions';

const content = 'Use the project test command.\n';
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const descriptorOf = (text: string, path: 'AGENTS.md' | 'CLAUDE.md' = 'AGENTS.md') => ({
  path,
  bytes: Buffer.byteLength(text),
  sha256: sha(text),
  truncated: false,
});
const context: CodeExecutionContext = {
  baseUrl: 'https://code.example/v1',
  codeSessionKey: 'session',
  executionProfile: 'stateful',
  statefulSessions: true,
  environmentType: 'attached',
  environmentId: 'machine',
  bridgeWorkerId: 'worker',
  codeWorkspace: {
    environmentId: 'machine',
    workspaceId: 'primary',
    operations: ['read_file'],
    instructions: [descriptorOf(content)],
  },
};
const workspace = context.codeWorkspace!;
const readResult = (text = content, extra: Record<string, unknown> = {}) => ({
  protocolVersion: 1,
  operation: 'read_file',
  workspaceId: 'primary',
  path: 'AGENTS.md',
  content: text,
  startLine: 1,
  endLine: text.split('\n').length,
  truncated: false,
  ...extra,
});
const response = (text = content) =>
  new Response(JSON.stringify(readResult(text)), { status: 200 });

/** Answers each read with the content keyed by its workspace id. */
const serve = (contents: Record<string, string>) =>
  jest.fn(async (_url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const { workspaceId } = JSON.parse(init?.body as string) as { workspaceId: string };
    return new Response(JSON.stringify(readResult(contents[workspaceId], { workspaceId })));
  });

type LoadParams = Omit<RepositoryInstructionReadParams, 'mode'> & {
  mode?: RepositoryInstructionMode;
  assertContent?: (content: string) => void;
};

/** Reads then renders, the two halves a source runs across initialization. */
async function load(
  loader: RepositoryInstructionLoader,
  { assertContent = jest.fn(), ...params }: LoadParams,
): Promise<string | undefined> {
  const read = await loader.read(params);
  return renderRepositoryInstructions(read, {
    mode: params.mode,
    context: params.context,
    assertContent,
  });
}

const base = {
  enabled: true,
  context,
  principalId: 'alice',
  authHeaders: async () => ({}),
};

describe('repository instruction loading', () => {
  let warn: jest.SpyInstance;
  beforeEach(() => {
    warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
  });
  afterEach(() => {
    warn.mockRestore();
  });

  it('discloses the scope of each authorized workspace’s instructions', async () => {
    const assertContent = jest.fn();
    const fetchImpl = serve({ primary: content, secondary: content });
    const result = await load(createRepositoryInstructionLoader(), {
      ...base,
      context: {
        ...context,
        additionalCodeWorkspaces: [
          { ...workspace, workspaceId: 'secondary' },
          { ...workspace, workspaceId: 'blocked', operations: ['list_files'] },
        ],
      },
      assertContent,
      fetchImpl,
    });

    expect(result).toContain('"workspace":"primary"');
    expect(result).toContain('"workspace":"secondary"');
    expect(result).toContain('only when working in the named workspace');
    expect(result).not.toContain('"workspace":"blocked"');
    expect(assertContent).toHaveBeenCalledTimes(2);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('reads nothing for an agent without an attached workspace or without a file', async () => {
    const fetchImpl = jest.fn(async () => response());
    const authHeaders = jest.fn(async () => ({}));
    const loader = createRepositoryInstructionLoader();
    const input = { ...base, authHeaders, fetchImpl };

    expect(
      await load(loader, {
        ...input,
        context: { ...context, environmentType: undefined, codeWorkspace: undefined },
      }),
    ).toBeUndefined();
    expect(
      await load(loader, {
        ...input,
        context: { ...context, codeWorkspace: { ...workspace, instructions: [] } },
      }),
    ).toBeUndefined();
    expect(
      await load(loader, {
        ...input,
        context: { ...context, codeWorkspace: { ...workspace, instructions: undefined } },
      }),
    ).toBeUndefined();
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(authHeaders).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it('honors the endpoint switch and file list', async () => {
    const fetchImpl = jest.fn(async () => response());
    const loader = createRepositoryInstructionLoader();
    expect(await load(loader, { ...base, fetchImpl, config: { enabled: false } })).toBeUndefined();
    expect(
      await load(loader, {
        ...base,
        fetchImpl,
        config: { files: ['CLAUDE.md'] },
      }),
    ).toBeUndefined();
    expect(fetchImpl).not.toHaveBeenCalled();

    const claude = 'Run the linter.\n';
    const result = await load(loader, {
      ...base,
      config: { files: ['CLAUDE.md'] },
      context: {
        ...context,
        codeWorkspace: { ...workspace, instructions: [descriptorOf(claude, 'CLAUDE.md')] },
      },
      fetchImpl: async () =>
        new Response(JSON.stringify(readResult(claude, { path: 'CLAUDE.md' }))),
    });
    expect(result).toContain('"source":"CLAUDE.md"');
    expect(result).toContain('Run the linter.');
  });

  it('cuts oversized instructions at a line within the byte budget and says so', async () => {
    const lines = Array.from({ length: 200 }, (_, index) => `- rule ${index} ✓`).join('\n');
    const loader = createRepositoryInstructionLoader();
    const assertContent = jest.fn();
    const result = await load(loader, {
      ...base,
      config: { maxBytes: 1024 },
      context: { ...context, codeWorkspace: { ...workspace, instructions: [descriptorOf(lines)] } },
      fetchImpl: async () => response(lines),
      assertContent,
    });
    const shown = assertContent.mock.calls[0][0] as string;
    expect(Buffer.byteLength(shown)).toBeLessThanOrEqual(1024);
    expect(shown.endsWith('✓\n')).toBe(true);
    expect(lines.startsWith(shown)).toBe(true);
    expect(result).toContain(
      `[Repository instructions truncated after ${Buffer.byteLength(shown)} bytes. Read AGENTS.md in this workspace for the rest.]`,
    );
    expect(result).not.toContain('rule 199');

    const whole = await load(loader, {
      ...base,
      context: {
        ...context,
        codeWorkspace: {
          ...workspace,
          instructions: [{ ...descriptorOf(lines), truncated: true }],
        },
      },
      fetchImpl: async () => new Response(JSON.stringify(readResult(lines, { truncated: true }))),
    });
    expect(whole).toContain('rule 199');
    expect(whole).toContain('Read AGENTS.md in this workspace for the rest.');
  });

  it('shares one budget across additional workspaces and names those left out', async () => {
    const text = 'x'.repeat(700) + '\n';
    const assertContent = jest.fn();
    const additional = ['second', 'third', 'fourth'].map((workspaceId) => ({
      ...workspace,
      workspaceId,
      instructions: [descriptorOf(text)],
    }));
    const fetchImpl = serve({ primary: text, second: text, third: text, fourth: text });
    const result = await load(createRepositoryInstructionLoader(), {
      ...base,
      config: { maxBytes: 1024 },
      context: {
        ...context,
        codeWorkspace: { ...workspace, instructions: [descriptorOf(text)] },
        additionalCodeWorkspaces: additional,
      },
      fetchImpl,
      assertContent,
    });

    expect(fetchImpl).toHaveBeenCalledTimes(3);
    const shown = assertContent.mock.calls.map(([value]) => Buffer.byteLength(value as string));
    expect(shown[0]).toBe(701);
    expect(shown[1]).toBe(701);
    expect(shown[1] + shown[2]).toBeLessThanOrEqual(1024);
    expect(result).toContain('"workspace":"third"');
    expect(result).toContain(
      '[Repository instructions not loaded, to stay within the instruction budget: AGENTS.md in "fourth".',
    );
  });

  it('continues without instructions when the worker is unavailable, and logs why', async () => {
    const loader = createRepositoryInstructionLoader();
    const offline = jest.fn(async () => {
      throw new TypeError('fetch failed');
    });
    expect(await load(loader, { ...base, fetchImpl: offline })).toBeUndefined();
    expect(
      await load(loader, {
        ...base,
        fetchImpl: async () => new Response('{"error":"worker_offline"}', { status: 503 }),
      }),
    ).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(
      '[repositoryInstructions] Continuing without repository instructions',
      expect.objectContaining({ workspaceId: 'primary', path: 'AGENTS.md', timedOut: false }),
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain(content);
  });

  it('starts the read when the source is created, before initialization asks for it', async () => {
    const fetchImpl = jest.fn(async () => response());
    const source = createRepositoryInstructionSource({
      ...base,
      loader: createRepositoryInstructionLoader(),
      getAuthHeaders: async () => ({}),
      fetchImpl,
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await expect(source.load({ assertContent: jest.fn() })).resolves.toContain(
      'Use the project test command.',
    );
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('reuses the first prefetch and its deadline across a tool-loader retry', async () => {
    jest.useFakeTimers();
    try {
      const fetchImpl = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>(
        (_url, init) =>
          new Promise((_, reject) => {
            const signal = init?.signal;
            signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
          }),
      );
      const params = {
        ...base,
        loader: createRepositoryInstructionLoader(),
        getAuthHeaders: async () => ({}),
        config: { timeoutMs: 100 },
        fetchImpl,
      };
      const prefetch = createRepositoryInstructionPrefetch();
      const first = prefetch(params);
      await jest.advanceTimersByTimeAsync(70);
      expect(fetchImpl).toHaveBeenCalledTimes(1);

      const retry = prefetch({ ...params, context: { ...context } });
      expect(retry).toBe(first);
      const result = retry.load({ assertContent: jest.fn() });
      await jest.advanceTimersByTimeAsync(30);
      await expect(result).resolves.toBeUndefined();
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('does not reuse instructions if the retry no longer authorizes the same snapshot', async () => {
    const fetchImpl = jest.fn(async () => response());
    const params = {
      ...base,
      loader: createRepositoryInstructionLoader(),
      getAuthHeaders: async () => ({}),
      fetchImpl,
    };
    const prefetch = createRepositoryInstructionPrefetch();
    const first = prefetch(params);
    const loadParams = { assertContent: jest.fn() };
    await expect(first.load(loadParams)).resolves.toContain('Use the project test command.');

    for (const retry of [
      { ...params, enabled: false },
      {
        ...params,
        context: { ...context, codeWorkspace: { ...workspace, workspaceInstanceId: 'different' } },
      },
      {
        ...params,
        context: {
          ...context,
          codeWorkspace: { ...workspace, instructions: [descriptorOf('Changed snapshot')] },
        },
      },
    ]) {
      await expect(prefetch(retry).load(loadParams)).resolves.toBeUndefined();
    }
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('does not retry a typed 429 when the configured Code API wait budget is zero', async () => {
    const fetchImpl = jest
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'rate_limited', retry_after_seconds: 0 }), {
          status: 429,
          headers: { 'Retry-After': '0' },
        }),
      )
      .mockResolvedValueOnce(response());

    const result = await load(createRepositoryInstructionLoader(), {
      ...base,
      codeApiMaxRetryWaitMs: 0,
      fetchImpl,
    });

    expect(result).toBeUndefined();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('refreshes instruction-read authorization for a typed 429 retry', async () => {
    jest.useFakeTimers();
    try {
      const fetchImpl = jest
        .fn()
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ error: 'rate_limited' }), {
            status: 429,
            headers: { 'Retry-After': '0' },
          }),
        )
        .mockResolvedValueOnce(response());
      let minted = 0;
      const authHeaders = jest.fn(async () => ({ Authorization: `Bearer token-${++minted}` }));
      const loader = createRepositoryInstructionLoader();
      const input = {
        ...base,
        authHeaders,
        fetchImpl,
        codeApiMaxRetryWaitMs: 100,
        config: { timeoutMs: 500 },
      };
      const result = load(loader, input);
      await jest.advanceTimersByTimeAsync(100);
      await expect(result).resolves.toContain('Use the project test command.');
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      expect(fetchImpl.mock.calls.map((call) => call[1]?.headers.Authorization)).toEqual([
        'Bearer token-1',
        'Bearer token-2',
      ]);
      await expect(load(loader, input)).resolves.toContain('Use the project test command.');
      expect(authHeaders).toHaveBeenCalledTimes(3);
      expect(fetchImpl).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });

  it('bounds optional authorization waits and preserves explicit cancellation', async () => {
    jest.useFakeTimers();
    try {
      const loader = createRepositoryInstructionLoader();
      const args = {
        ...base,
        principalId: 'test',
        authHeaders: () => new Promise<Record<string, string>>(() => {}),
      };
      const pending = load(loader, args);
      await jest.advanceTimersByTimeAsync(2000);
      expect(await pending).toBeUndefined();
      expect(warn).toHaveBeenCalledWith(
        '[repositoryInstructions] Continuing without repository instructions',
        expect.objectContaining({ timedOut: true }),
      );
      let settled = false;
      const slower = load(loader, { ...args, config: { timeoutMs: 5000 } }).then((result) => {
        settled = true;
        return result;
      });
      await jest.advanceTimersByTimeAsync(2000);
      expect(settled).toBe(false);
      await jest.advanceTimersByTimeAsync(3000);
      expect(await slower).toBeUndefined();
      expect(
        await load(loader, {
          ...args,
          authHeaders: async () => {
            throw new Error('unavailable');
          },
        }),
      ).toBeUndefined();
      const controller = new AbortController();
      const source = createRepositoryInstructionSource({
        ...args,
        loader,
        signal: controller.signal,
        getAuthHeaders: () => new Promise<Record<string, string>>(() => {}),
      });
      const cancelled = source.load({ signal: controller.signal, assertContent: jest.fn() });
      controller.abort(new Error('cancelled'));
      await expect(cancelled).rejects.toThrow('cancelled');
    } finally {
      jest.useRealTimers();
    }
  });

  it('checks authorization and content policy on cache hits, without cross-principal reuse', async () => {
    const loader = createRepositoryInstructionLoader();
    const fetchImpl = jest.fn(async () => response());
    const authHeaders = jest.fn(async () => ({ Authorization: 'Bearer test' }));
    const assertContent = jest.fn();
    const input = { ...base, fetchImpl, authHeaders, assertContent };
    const first = await load(loader, input);
    expect(first).toContain('Use the project test command.');
    expect(await load(loader, input)).toBe(first);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(authHeaders).toHaveBeenCalledTimes(2);
    expect(assertContent).toHaveBeenCalledTimes(2);
    await load(loader, { ...input, principalId: 'bob' });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(await load(loader, { ...input, mode: 'off' })).toBeUndefined();
    expect(await load(loader, { ...input, enabled: false })).toBeUndefined();
    expect(await load(loader, { ...input, mode: 'defer' })).toContain('unless they conflict');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('reads and caches instructions within the resolved conversation worktree', async () => {
    const loader = createRepositoryInstructionLoader();
    let requestBody: string | undefined;
    const fetchImpl = jest.fn(
      async (_input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        requestBody = init?.body as string | undefined;
        return response();
      },
    );
    const workspaceInstanceId = 'f'.repeat(64);
    const input = {
      ...base,
      context: { ...context, codeWorkspace: { ...workspace, workspaceInstanceId } },
      fetchImpl,
    };

    await load(loader, input);
    await load(loader, input);

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(JSON.parse(requestBody!)).toMatchObject({ workspaceInstanceId });
  });

  it('omits changed, missing and unauthorized instruction snapshots', async () => {
    const loader = createRepositoryInstructionLoader();
    expect(
      await load(loader, { ...base, fetchImpl: async () => new Response('{}', { status: 404 }) }),
    ).toBeUndefined();
    expect(
      await load(loader, {
        ...base,
        context: {
          ...context,
          codeWorkspace: {
            ...workspace,
            instructions: [{ ...workspace.instructions![0], sha256: 'a'.repeat(64) }],
          },
        },
        fetchImpl: async () => response(),
      }),
    ).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(
      '[repositoryInstructions] Read did not match the advertised snapshot',
      { workspaceId: 'primary', path: 'AGENTS.md' },
    );
    expect(
      await load(loader, {
        ...base,
        context: { ...context, codeWorkspace: { ...workspace, operations: [] } },
      }),
    ).toBeUndefined();
  });
});

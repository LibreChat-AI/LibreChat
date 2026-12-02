import { createHash } from 'node:crypto';
import type { CodeExecutionContext } from '~/agents/execution';
import { createRepositoryInstructionLoader } from './instructions';

const content = 'Use the project test command.\n';
const sha256 = createHash('sha256').update(content).digest('hex');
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
    instructions: [
      { path: 'AGENTS.md', bytes: Buffer.byteLength(content), sha256, truncated: false },
    ],
  },
};
const response = () =>
  new Response(
    JSON.stringify({
      protocolVersion: 1,
      operation: 'read_file',
      workspaceId: 'primary',
      path: 'AGENTS.md',
      content,
      startLine: 1,
      endLine: 2,
      truncated: false,
    }),
    { status: 200 },
  );

describe('repository instruction loading', () => {
  it('discloses the scope of each authorized workspace’s instructions', async () => {
    const workspace = context.codeWorkspace!;
    const assertContent = jest.fn();
    const fetchImpl = jest.fn(async (_url, init) => {
      const { workspaceId } = JSON.parse(init.body) as { workspaceId: string };
      const result = await response().json();
      return new Response(JSON.stringify({ ...result, workspaceId }));
    });
    const result = await createRepositoryInstructionLoader()({
      enabled: true,
      context: {
        ...context,
        additionalCodeWorkspaces: [
          { ...workspace, workspaceId: 'secondary' },
          { ...workspace, workspaceId: 'blocked', operations: ['list_files'] },
        ],
      },
      principalId: 'alice',
      authHeaders: async () => ({}),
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

    const result = await createRepositoryInstructionLoader()({
      enabled: true,
      context,
      principalId: 'alice',
      authHeaders: async () => ({}),
      assertContent: jest.fn(),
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
      const load = createRepositoryInstructionLoader();
      const input = {
        enabled: true,
        context,
        principalId: 'alice',
        authHeaders,
        fetchImpl,
        codeApiMaxRetryWaitMs: 100,
        timeoutMs: 500,
        assertContent: jest.fn(),
      };
      const result = load(input);
      await jest.advanceTimersByTimeAsync(100);
      await expect(result).resolves.toContain('Use the project test command.');
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      expect(fetchImpl.mock.calls.map((call) => call[1]?.headers.Authorization)).toEqual([
        'Bearer token-1',
        'Bearer token-2',
      ]);
      await expect(load(input)).resolves.toContain('Use the project test command.');
      expect(authHeaders).toHaveBeenCalledTimes(3);
      expect(fetchImpl).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });

  it('bounds optional authorization waits and preserves explicit cancellation', async () => {
    jest.useFakeTimers();
    try {
      const load = createRepositoryInstructionLoader();
      const args = {
        enabled: true,
        context,
        principalId: 'test',
        assertContent: jest.fn(),
        authHeaders: () => new Promise<Record<string, string>>(() => {}),
      };
      const pending = load(args);
      await jest.advanceTimersByTimeAsync(2000);
      expect(await pending).toBeUndefined();
      let settled = false;
      const slower = load({ ...args, timeoutMs: 5000 }).then((result) => {
        settled = true;
        return result;
      });
      await jest.advanceTimersByTimeAsync(2000);
      expect(settled).toBe(false);
      await jest.advanceTimersByTimeAsync(3000);
      expect(await slower).toBeUndefined();
      expect(
        await load({
          ...args,
          authHeaders: async () => {
            throw new Error('unavailable');
          },
        }),
      ).toBeUndefined();
      const controller = new AbortController();
      const cancelled = load({ ...args, signal: controller.signal });
      controller.abort(new Error('cancelled'));
      await expect(cancelled).rejects.toThrow('cancelled');
    } finally {
      jest.useRealTimers();
    }
  });

  it('checks authorization and content policy on cache hits, without cross-principal reuse', async () => {
    const load = createRepositoryInstructionLoader();
    const fetchImpl = jest.fn(async () => response());
    const authHeaders = jest.fn(async () => ({ Authorization: 'Bearer test' }));
    const assertContent = jest.fn();
    const input = {
      enabled: true,
      context,
      principalId: 'alice',
      fetchImpl,
      authHeaders,
      assertContent,
    };
    const first = await load(input);
    expect(first).toContain('Use the project test command.');
    expect(await load(input)).toBe(first);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(authHeaders).toHaveBeenCalledTimes(2);
    expect(assertContent).toHaveBeenCalledTimes(2);
    await load({ ...input, principalId: 'bob' });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(await load({ ...input, mode: 'off' })).toBeUndefined();
    expect(await load({ ...input, enabled: false })).toBeUndefined();
    expect(await load({ ...input, mode: 'defer' })).toContain('unless they conflict');
  });

  it('reads and caches instructions within the resolved conversation worktree', async () => {
    const load = createRepositoryInstructionLoader();
    let requestBody: string | undefined;
    const fetchImpl = jest.fn(
      async (_input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        requestBody = init?.body as string | undefined;
        return response();
      },
    );
    const workspaceInstanceId = 'f'.repeat(64);
    const scopedContext = {
      ...context,
      codeWorkspace: { ...context.codeWorkspace!, workspaceInstanceId },
    };
    const input = {
      enabled: true,
      context: scopedContext,
      principalId: 'alice',
      fetchImpl,
      authHeaders: async () => ({}),
      assertContent: jest.fn(),
    };

    await load(input);
    await load(input);

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(JSON.parse(requestBody!)).toMatchObject({
      workspaceInstanceId,
    });
  });

  it('omits changed, missing and unauthorized instruction snapshots', async () => {
    const load = createRepositoryInstructionLoader();
    const input = {
      enabled: true,
      context,
      principalId: 'alice',
      authHeaders: async () => ({}),
      assertContent: jest.fn(),
    };
    expect(
      await load({ ...input, fetchImpl: async () => new Response('{}', { status: 404 }) }),
    ).toBeUndefined();
    expect(
      await load({
        ...input,
        context: {
          ...context,
          codeWorkspace: {
            ...context.codeWorkspace!,
            instructions: [{ ...context.codeWorkspace!.instructions![0], sha256: 'a'.repeat(64) }],
          },
        },
        fetchImpl: async () => response(),
      }),
    ).toBeUndefined();
    expect(
      await load({
        ...input,
        context: { ...context, codeWorkspace: { ...context.codeWorkspace!, operations: [] } },
      }),
    ).toBeUndefined();
  });
});

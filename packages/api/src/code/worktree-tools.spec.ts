import type { CodeExecutionContext } from '~/agents/execution';
import type { CodeBridgeFetch } from './bridge';
import { createWorkspaceLifecycleTools, workspaceLifecycleDefinitions } from './worktree-tools';

function context(durableRequests = true): CodeExecutionContext {
  return {
    environmentType: 'attached',
    baseUrl: 'https://worktree.test/v1',
    codeEnvironmentConfigSchema: { admission: { durableRequests } },
    codeWorkspace: {
      environmentId: 'machine',
      workspaceId: 'repo',
      linkedWorktrees: true,
      operations: ['create_worktree', 'remove_worktree'],
    },
  } as CodeExecutionContext;
}

test('exposes lifecycle tools only for eligible attached workspaces', () => {
  const attached = context();
  expect(workspaceLifecycleDefinitions(attached).map(({ name }) => name)).toEqual([
    'create_worktree',
    'remove_worktree',
  ]);
  expect(workspaceLifecycleDefinitions(context(false))).toEqual([]);
  attached.codeWorkspace!.workspaceInstanceId = 'a'.repeat(64);
  expect(workspaceLifecycleDefinitions(attached)).toEqual([]);
});

test('submits explicit lane targets through durable admission', async () => {
  const submitted: unknown[] = [];
  const fetchImpl: CodeBridgeFetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith('/capabilities')) return Response.json({ durableWorkspaceRequests: 1 });
    expect(init?.method).toBe('POST');
    expect(url).toMatch(/\/workspace-tools\/requests$/);
    const result = JSON.parse(String(init?.body));
    submitted.push(result);
    return Response.json(
      {
        requestId: new Headers(init?.headers).get('X-LibreChat-Workspace-Request-Id'),
        state: 'completed',
        result,
      },
      { status: 202 },
    );
  };
  const [create, remove] = createWorkspaceLifecycleTools({
    context: context(),
    authHeaders: {},
    fetchImpl,
  });
  const commit = 'a'.repeat(40);
  await expect(create.invoke({ name: 'probe', commit })).resolves.toContain(
    'Created .worktrees/probe',
  );
  await expect(remove.invoke({ name: 'probe' })).resolves.toContain('Removed .worktrees/probe');
  expect(submitted).toEqual([
    {
      protocolVersion: 1,
      workspaceId: 'repo',
      operation: 'create_worktree',
      worktree: 'probe',
      commit,
    },
    { protocolVersion: 1, workspaceId: 'repo', operation: 'remove_worktree', worktree: 'probe' },
  ]);
  await expect(remove.invoke({ name: '../probe' })).rejects.toThrow();
  expect(submitted).toHaveLength(2);
});

test('does not fall back to synchronous execution on a legacy bridge', async () => {
  const fetchImpl = jest.fn<ReturnType<CodeBridgeFetch>, Parameters<CodeBridgeFetch>>(async () =>
    Response.json({ durableWorkspaceRequests: 0 }),
  );
  const [, remove] = createWorkspaceLifecycleTools({
    context: context(),
    authHeaders: {},
    fetchImpl,
  });
  await expect(remove.invoke({ name: 'probe' })).rejects.toThrow();
  expect(fetchImpl).toHaveBeenCalledTimes(1);
});

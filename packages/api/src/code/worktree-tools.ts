import { tool } from '@librechat/agents/langchain/tools';
import type { DynamicStructuredTool } from '@librechat/agents/langchain/tools';
import type { LCToolRegistry, LCTool } from '@librechat/agents';
import type { CodeExecutionContext } from '~/agents/execution';
import type { CodeBridgeFetch } from './bridge';
import {
  executeWorkspaceTool,
  isLinkedWorktreeName,
  resolveAttachedWorkspaceAdmissionOptions,
  type WorkspaceLifecycleRequest,
  type WorkspaceToolAuthHeaders,
} from './workspace';
import {
  resolveAttachedWorkspaceQueueWaitMs,
  resolveAttachedWorkspaceRequestTimeoutMs,
  workspaceTargetParameter,
} from './command';

export const WORKTREE_LIFECYCLE_TOOLS = ['create_worktree', 'remove_worktree'] as const;
type Operation = (typeof WORKTREE_LIFECYCLE_TOOLS)[number];

export function isWorktreeLifecycleTool(name: string): name is Operation {
  return name === 'create_worktree' || name === 'remove_worktree';
}

function lifecycleTargets(context: CodeExecutionContext, operation: Operation): string[] {
  if (
    context.environmentType !== 'attached' ||
    resolveAttachedWorkspaceAdmissionOptions(context.codeEnvironmentConfigSchema).admission
      ?.durableRequests !== true
  ) {
    return [];
  }
  return [context.codeWorkspace, ...(context.additionalCodeWorkspaces ?? [])].flatMap(
    (workspace) =>
      workspace?.linkedWorktrees === true &&
      workspace.workspaceInstanceId == null &&
      workspace.operations.includes(operation)
        ? [workspace.workspaceId]
        : [],
  );
}

export function workspaceLifecycleDefinitions(context: CodeExecutionContext): LCTool[] {
  return WORKTREE_LIFECYCLE_TOOLS.flatMap((name) => {
    const targets = lifecycleTargets(context, name);
    if (targets.length === 0) return [];
    const create = name === 'create_worktree';
    const mustSelect = !targets.includes(context.codeWorkspace?.workspaceId ?? '');
    return [
      {
        name,
        toolType: 'builtin',
        allowed_callers: ['direct'],
        description: create
          ? 'Create a detached linked Git worktree from a full local commit ID while commands in sibling worktrees continue. Run commands in the new lane by passing the returned path as cwd.'
          : 'Remove one clean linked Git worktree while commands in sibling worktrees continue. Stop work in the target first. The branch is preserved. Dirty, ignored, locked or unreferenced work is refused.',
        parameters: {
          type: 'object',
          properties: {
            name: {
              type: 'string',
              description: 'Single directory name under .worktrees, such as fix-tests.',
            },
            ...(create
              ? {
                  commit: {
                    type: 'string',
                    description:
                      'Full local Git commit ID, obtained with git rev-parse from a lane. Branch names are not accepted.',
                  },
                }
              : {}),
            ...(mustSelect || targets.length > 1
              ? { workspace: workspaceTargetParameter(targets) }
              : {}),
          },
          required: ['name', ...(create ? ['commit'] : []), ...(mustSelect ? ['workspace'] : [])],
        },
      } satisfies LCTool,
    ];
  });
}

export function createWorkspaceLifecycleTools({
  context,
  authHeaders,
  fetchImpl,
}: {
  context: CodeExecutionContext;
  authHeaders: WorkspaceToolAuthHeaders;
  fetchImpl?: CodeBridgeFetch;
}): DynamicStructuredTool[] {
  const config = context.codeEnvironmentConfigSchema;
  return workspaceLifecycleDefinitions(context).flatMap((definition) => {
    const operation = definition.name;
    if (!isWorktreeLifecycleTool(operation) || definition.parameters == null) return [];
    const targets = lifecycleTargets(context, operation);
    return [
      tool(
        async (input: { name: string; commit?: string; workspace?: string }, invocation) => {
          const workspaceId = input.workspace ?? context.codeWorkspace?.workspaceId;
          if (workspaceId == null || !targets.includes(workspaceId)) {
            throw new Error('Choose an attached workspace that supports this worktree operation.');
          }
          if (!isLinkedWorktreeName(input.name))
            throw new Error('Supply a single valid worktree name.');
          const target = { protocolVersion: 1, workspaceId, worktree: input.name } as const;
          let request: WorkspaceLifecycleRequest;
          if (operation === 'create_worktree') {
            if (
              typeof input.commit !== 'string' ||
              !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(input.commit)
            ) {
              throw new Error('Supply a full local Git commit ID.');
            }
            request = { ...target, operation, commit: input.commit };
          } else {
            request = { ...target, operation };
          }
          await executeWorkspaceTool({
            baseURL: context.baseUrl,
            authHeaders,
            request,
            linkedWorktrees: true,
            signal: invocation?.signal,
            fetchImpl,
            maxQueueWaitMs: resolveAttachedWorkspaceQueueWaitMs(config),
            maxRequestTimeoutMs: resolveAttachedWorkspaceRequestTimeoutMs(config),
            ...resolveAttachedWorkspaceAdmissionOptions(config),
          });
          return operation === 'create_worktree'
            ? `Created .worktrees/${input.name} in workspace ${workspaceId}.`
            : `Removed .worktrees/${input.name} from workspace ${workspaceId}.`;
        },
        {
          name: operation,
          description: definition.description,
          schema: structuredClone(definition.parameters),
        },
      ) as unknown as DynamicStructuredTool,
    ];
  });
}

export function loadWorkspaceLifecycleTools({
  enabled,
  names,
  registry,
  context,
  authHeaders,
}: {
  enabled: boolean;
  names: readonly string[];
  registry?: LCToolRegistry;
  context: CodeExecutionContext;
  authHeaders: WorkspaceToolAuthHeaders;
}): DynamicStructuredTool[] {
  if (!enabled || !registry) return [];
  const requested = new Set(
    names.filter((name) => isWorktreeLifecycleTool(name) && registry.has(name)),
  );
  if (!requested.size) return [];
  return createWorkspaceLifecycleTools({ context, authHeaders }).filter(({ name }) =>
    requested.has(name),
  );
}

import { Constants } from '@librechat/agents';
import { logger } from '@librechat/data-schemas';
import { Tools, isActionTool, PermissionTypes, AgentCapabilities } from 'librechat-data-provider';
import type { StructuredToolInterface } from '@librechat/agents/langchain/tools';
import type { LCToolRegistry } from '@librechat/agents';
import type {
  CodeCapabilityConfigLoader,
  resolveCodeExecutionWorkspaceContext,
} from '~/code/capabilities';
import type { CheckToolRolePermissionParams } from '~/tools/rolePermissions';
import type { loadWorkspaceLifecycleTools } from '~/code/worktree-tools';
import type { RequestAgentCodeExecutionParams } from '~/code/agent';
import type { CodeExecutionContext } from '~/agents/execution';
import type { RequestBody, ServerRequest } from '~/types';
import { isRunFileCodeTool, requiresCodeWorkspaceCapabilities } from '~/agents/tools';
import { resolveAgentCodeExecution, withRequestCodeInputs } from '~/code/agent';
import { supportsProgrammaticCodeExecution } from '~/code/capabilities';
import { getRunFileAgent, resolveRunFileBatchRoute } from './host';
import { resolveBashWorkspaceCapabilities } from '~/code/command';
import { checkToolRolePermission } from '~/tools/rolePermissions';
import { WORKTREE_LIFECYCLE_TOOLS } from '~/code/worktree-tools';
import { codeExecutionAuthHeaders } from '~/agents/execution';
import { inspectExecutionActions } from '~/actions/update';
import { createToolPreparation } from '../preparation';

/**
 * The code route of one batch of tool calls, under the per-agent rule of initialization. It covers
 * the executing agent, also across handoffs and subagents, and takes nothing from the model.
 * `shared` and `started` belong to a run that shares files.
 */
export async function resolveToolBatchRoute({
  req,
  agent,
  toolNames,
  signal,
  shared,
  started,
  capabilities,
  requestBody,
  conversationId,
  getRoleByName,
  getAppConfig,
  resolveWorkspace,
}: {
  req: ServerRequest;
  agent: RequestAgentCodeExecutionParams['agent'];
  toolNames: readonly string[];
  signal?: AbortSignal;
  shared?: CodeExecutionContext;
  /** What the start of the run decided for this agent. */
  started?: { codeEnvAvailable?: boolean };
  capabilities?: ReadonlySet<string>;
  requestBody?: RequestBody;
  conversationId?: string | null;
  getRoleByName: CheckToolRolePermissionParams['getRoleByName'];
  getAppConfig?: CodeCapabilityConfigLoader;
  resolveWorkspace: typeof resolveCodeExecutionWorkspaceContext;
}): Promise<{
  context?: CodeExecutionContext;
  codeExecutionEnabled: boolean;
  unavailable?: ReadonlyMap<string, string>;
}> {
  const executing = getRunFileAgent(agent ?? undefined, shared != null ? started : undefined);
  let enabled = false;
  let denied = false;
  const { context, unavailable } = await resolveRunFileBatchRoute({
    toolNames,
    signal,
    shared,
    resolve: async () => {
      /** Short-circuits before the role read, so an agent without `execute_code` or a
       *  deployment with the capability off pays nothing for the check. */
      const allowed =
        capabilities?.has(AgentCapabilities.execute_code) === true &&
        executing?.tools?.includes(Tools.execute_code) === true &&
        (await checkToolRolePermission({
          req,
          user: req.user,
          permissionType: PermissionTypes.RUN_CODE,
          getRoleByName,
          context: 'loadToolsForExecution',
          throwOnError: true,
        }));

      denied = !allowed && executing?.tools?.includes(Tools.execute_code) === true;
      const { codeEnvAvailable, context: base } = resolveAgentCodeExecution(
        withRequestCodeInputs({
          req,
          agent: executing,
          requestBody,
          codeExecutionAvailable: allowed,
          statefulSessionsAvailable:
            capabilities?.has(AgentCapabilities.stateful_code_sessions) === true,
          conversationId: conversationId ?? requestBody?.conversationId,
        }),
      );
      enabled = codeEnvAvailable;
      return resolveWorkspace({
        context: base,
        requiresLiveCapabilities: requiresCodeWorkspaceCapabilities(toolNames),
        requestedSelections: requestBody?.codeWorkspaces,
        persistedSelections: req.resolvedConversation?.codeWorkspaces,
        environments: req.config?.endpoints?.agents?.statefulCodeSessions?.environments,
        getAppConfig,
      });
    },
  });
  if (denied && !unavailable) {
    // The host can answer file calls without looking up a loaded tool.
    const names = toolNames.filter(isRunFileCodeTool);
    return {
      context,
      codeExecutionEnabled: false,
      unavailable: new Map(
        names.map((name) => [name, 'Code execution is not permitted. This tool was not run.']),
      ),
    };
  }
  return { context, unavailable, codeExecutionEnabled: unavailable == null && enabled };
}

/** One execution-time decision for direct calls and the tools reachable through programmatic calls. */
export async function prepareToolBatch<
  T extends { metadata: { domain: string; raw_spec?: string } },
  Entry,
>({
  readCapabilities,
  readActions,
  inspect,
  domains,
  actionsEnabled,
  toolRegistry,
  getAuthHeaders,
  createSearch,
  createProgrammatic,
  createBash,
  loadLifecycle,
  bindActions,
  ...route
}: Omit<Parameters<typeof resolveToolBatchRoute>[0], 'capabilities'> & {
  readCapabilities: () => Promise<Set<string>>;
  readActions: (names: string[]) => Promise<T[]>;
  inspect: (actions: T[]) => Promise<T[]>;
  domains: Parameters<typeof inspectExecutionActions>[3];
  actionsEnabled?: boolean;
  toolRegistry?: LCToolRegistry;
  getAuthHeaders: Parameters<typeof codeExecutionAuthHeaders>[0];
  createSearch: () => StructuredToolInterface;
  createProgrammatic: (
    authHeaders: () => Promise<Record<string, string>>,
    context: CodeExecutionContext,
  ) => StructuredToolInterface;
  createBash: (
    authHeaders: () => Promise<Record<string, string>>,
    context: CodeExecutionContext,
    bash: ReturnType<typeof resolveBashWorkspaceCapabilities>,
  ) => Promise<StructuredToolInterface>;
  loadLifecycle: typeof loadWorkspaceLifecycleTools;
  bindActions: (snapshot: Awaited<ReturnType<typeof inspectExecutionActions<T>>>) => {
    resolve: (name: string) => Entry | undefined;
    create: (name: string, entry: Entry) => Promise<StructuredToolInterface | null | undefined>;
  };
}): Promise<{
  loadedTools: StructuredToolInterface[];
  regular: ReturnType<typeof createToolPreparation>['regular'];
  loadActions: (names: string[]) => Promise<StructuredToolInterface[]>;
  unavailable: ReadonlyMap<string, string>;
  configuration: { codeExecutionContext?: CodeExecutionContext; toolRegistry?: LCToolRegistry };
  codeExecutionEnabled: boolean;
  isPTC: boolean;
  canLoadPTC: boolean;
}> {
  const { signal, toolNames, req, agent } = route;
  const ptcToolNames = [
    Constants.BASH_PROGRAMMATIC_TOOL_CALLING,
    Constants.PROGRAMMATIC_TOOL_CALLING,
  ].filter((name) => toolNames.includes(name));
  const batch = createToolPreparation(signal);
  const capabilities = await batch.capabilities(toolNames, actionsEnabled, readCapabilities);
  const actions = actionsEnabled ?? capabilities?.has(AgentCapabilities.actions) === true;
  const { context, codeExecutionEnabled, unavailable } = await resolveToolBatchRoute({
    ...route,
    capabilities,
  });
  for (const [name, reason] of unavailable ?? []) {
    if (!batch.unavailable.has(name)) batch.unavailable.set(name, reason);
  }

  const isPTC =
    toolRegistry != null &&
    ptcToolNames.length > 0 &&
    codeExecutionEnabled &&
    capabilities?.has(AgentCapabilities.programmatic_tools) === true;
  const canLoadPTC =
    isPTC &&
    (await batch.prepare(ptcToolNames, () =>
      supportsProgrammaticCodeExecution(
        context,
        req.config?.endpoints?.agents?.statefulCodeSessions?.environments,
        route.getAppConfig,
      ),
    )) === true;

  let preparedActionSnapshot: Awaited<ReturnType<typeof inspectExecutionActions<T>>> | undefined;
  if (agent && actions) {
    const names = new Set(toolNames.filter((name) => isActionTool(name)));
    if (canLoadPTC && toolRegistry) {
      for (const name of toolRegistry.keys()) {
        if (isActionTool(name)) names.add(name);
      }
    }
    if (names.size) {
      const requested = [...names];
      const reason = 'The action did not pass the required checks.';
      preparedActionSnapshot = await batch.prepare(
        requested,
        async () => {
          const stored = await readActions(requested);
          return inspectExecutionActions(stored, requested, inspect, domains, (affected, error) =>
            batch.refuse(affected, error, reason),
          );
        },
        reason,
      );
    }
  }
  const loadedTools: StructuredToolInterface[] = [];
  const search = toolNames.includes(Constants.TOOL_SEARCH);
  logger.debug(
    `[loadToolsForExecution] isToolSearch: ${search}, toolRegistry: ${toolRegistry?.size ?? 'undefined'}`,
  );
  if (search && toolRegistry) {
    await batch.prepare([Constants.TOOL_SEARCH], () => loadedTools.push(createSearch()));
  }

  const bash = context && resolveBashWorkspaceCapabilities(context);
  const requestedBash = toolNames.includes(Constants.BASH_TOOL);
  const canLoadBash =
    requestedBash &&
    codeExecutionEnabled &&
    toolRegistry?.has(Constants.BASH_TOOL) &&
    bash?.available;
  if (requestedBash && !canLoadBash) {
    logger.warn(
      `[loadToolsForExecution] Skipping unregistered or unauthorized ${Constants.BASH_TOOL}. ` +
        `User: ${req.user?.id} | Agent: ${agent?.id ?? 'unknown'}`,
    );
  }
  if (context && codeExecutionEnabled) {
    const authHeaders = () => codeExecutionAuthHeaders(getAuthHeaders, context);
    if (canLoadPTC) {
      for (const name of ptcToolNames) {
        await batch.prepare([name], () => {
          const tool = createProgrammatic(authHeaders, context);
          tool.name = name;
          loadedTools.push(tool);
        });
      }
    }
    if (canLoadBash && bash) {
      await batch.prepare([Constants.BASH_TOOL], async () =>
        loadedTools.push(await createBash(authHeaders, context, bash)),
      );
    }
    const lifecycle = await batch.prepare(WORKTREE_LIFECYCLE_TOOLS, () =>
      loadLifecycle({
        enabled: codeExecutionEnabled,
        names: toolNames,
        registry: toolRegistry,
        context,
        authHeaders,
      }),
    );
    if (lifecycle) loadedTools.push(...lifecycle);
  }

  async function loadActions(names: string[]): Promise<StructuredToolInterface[]> {
    if (!names.length || !agent) return [];
    if (!actions) {
      logger.warn(
        `[loadToolsForExecution] Capability "${AgentCapabilities.actions}" unavailable. ` +
          `Skipping action tool execution. User: ${req.user?.id} | Agent: ${agent.id} | Tools: ${names.join(', ')}`,
      );
      return [];
    }
    const tools = await batch.prepare(names, () => {
      const { resolve, create } = bindActions(preparedActionSnapshot ?? []);
      return batch.actionTools(names, resolve, create);
    });
    return tools ?? [];
  }

  return {
    loadedTools,
    regular: batch.regular,
    loadActions,
    unavailable: batch.unavailable,
    configuration: {
      codeExecutionContext: context,
      ...((search || canLoadPTC) && toolRegistry && { toolRegistry }),
    },
    codeExecutionEnabled,
    isPTC,
    canLoadPTC,
  };
}

import { Tools, PermissionTypes, AgentCapabilities } from 'librechat-data-provider';
import type {
  CodeCapabilityConfigLoader,
  resolveCodeExecutionWorkspaceContext,
} from '~/code/capabilities';
import type { CheckToolRolePermissionParams } from '~/tools/rolePermissions';
import type { RequestAgentCodeExecutionParams } from '~/code/agent';
import type { CodeExecutionContext } from '~/agents/execution';
import type { RequestBody, ServerRequest } from '~/types';
import { resolveAgentCodeExecution, withRequestCodeInputs } from '~/code/agent';
import { getRunFileAgent, resolveRunFileBatchRoute } from './host';
import { requiresCodeWorkspaceCapabilities } from '~/agents/tools';
import { checkToolRolePermission } from '~/tools/rolePermissions';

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
  context: CodeExecutionContext;
  codeExecutionEnabled: boolean;
  unavailable?: ReadonlyMap<string, string>;
}> {
  const executing = getRunFileAgent(agent ?? undefined, shared != null ? started : undefined);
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
    }));

  let enabled = false;
  const { context, unavailable } = await resolveRunFileBatchRoute({
    toolNames,
    signal,
    shared,
    resolve: () => {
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
  return { context, unavailable, codeExecutionEnabled: unavailable == null && enabled };
}

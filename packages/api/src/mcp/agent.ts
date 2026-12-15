import type { MCPManager } from './MCPManager';
import type { RequestBody } from '~/types';
import { withMCPAgentContext } from './request';

type ToolInvocation = Parameters<MCPManager['callTool']>[0];
export type AgentMCPToolInvoker = (
  manager: Pick<MCPManager, 'callTool'>,
  invocation: ToolInvocation,
) => ReturnType<MCPManager['callTool']>;

/**
 * The tool keys an agent has in this run. A parallel agent reaches tool loading with its saved keys
 * already replaced by loaded tools, and only the run's registry still names them.
 */
export function getAgentToolKeys(
  tools: readonly unknown[] | undefined,
  registry: Pick<Map<string, unknown>, 'keys'> | undefined,
): string[] {
  const saved = (tools ?? []).filter((key): key is string => typeof key === 'string');
  return [...new Set([...saved, ...(registry?.keys() ?? [])])];
}

/** Own the tool identity and request-scoped invocation options across construction and retries. */
export function createAgentMCPTool<
  T extends {
    agentId?: string;
    /** Every tool key saved on the agent, not just the one being built. */
    agentTools?: readonly string[];
    requestBody?: RequestBody;
    imageInputMimeTypes?: readonly string[];
  },
  R,
>(input: T, construct: (bound: T & { invokeTool: AgentMCPToolInvoker }) => R): R {
  const { agentId, agentTools, imageInputMimeTypes } = input;
  return construct({
    ...input,
    requestBody: withMCPAgentContext(input.requestBody, agentId),
    invokeTool: (manager, invocation) =>
      manager.callTool({
        ...invocation,
        requestBody: withMCPAgentContext(invocation.requestBody, agentId),
        ...(agentId && { agent: { id: agentId, tools: agentTools ?? [] } }),
        ...(imageInputMimeTypes !== undefined && invocation.imageInputMimeTypes === undefined
          ? { imageInputMimeTypes }
          : {}),
      }),
  });
}

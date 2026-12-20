import type { TMCPFileTransferConfig } from 'librechat-data-provider';
import type {
  MCPFileDestinationResolver,
  MCPFileTransferMimeDetector,
  MCPFileTransferSaver,
} from './fileTransfer';
import type { TurnUsage } from '~/insights/record';
import type { MCPAgentTools } from './apps/scope';
import type { MCPManager } from './MCPManager';
import type { RequestBody } from '~/types';
import { withMCPAgentContext } from './request';

type ToolInvocation = Parameters<MCPManager['callTool']>[0];
export type AgentMCPToolInvoker = (
  manager: Pick<MCPManager, 'callTool'>,
  invocation: ToolInvocation,
) => ReturnType<MCPManager['callTool']>;

/**
 * The tools an agent has in this run. A parallel agent reaches tool loading with its saved keys
 * already replaced by loaded tools, and only the run's registry still names them.
 */
export function getMCPAgentTools({
  tools = [],
  registry,
  serverNames,
}: {
  tools?: readonly unknown[];
  registry?: Pick<Map<string, unknown>, 'keys'>;
  serverNames: readonly string[];
}): MCPAgentTools {
  const saved = tools.filter((key): key is string => typeof key === 'string');
  return { keys: [...new Set([...saved, ...(registry?.keys() ?? [])])], serverNames };
}

/** Own the tool identity and request-scoped invocation options across construction and retries. */
export function createAgentMCPTool<
  T extends {
    turnUsage?: TurnUsage;
    agentId?: string;
    /** Every tool key saved on the agent, not just the one being built. */
    agentTools?: MCPAgentTools;
    requestBody?: RequestBody;
    imageInputMimeTypes?: readonly string[];
    fileTransferPolicy?: TMCPFileTransferConfig;
    saveMCPFile?: MCPFileTransferSaver;
    detectMCPFileType?: MCPFileTransferMimeDetector;
    reserveMCPFileDestination?: MCPFileDestinationResolver;
    sandboxDirectory?: string;
  },
  R,
>(input: T, construct: (bound: T & { invokeTool: AgentMCPToolInvoker }) => R): R {
  const {
    agentId,
    agentTools,
    imageInputMimeTypes,
    fileTransferPolicy,
    saveMCPFile,
    detectMCPFileType,
    reserveMCPFileDestination,
    sandboxDirectory,
  } = input;
  return construct({
    ...input,
    requestBody: withMCPAgentContext(input.requestBody, agentId),
    invokeTool: (manager, invocation) =>
      manager.callTool({
        ...invocation,
        turnUsage: input.turnUsage,
        requestBody: withMCPAgentContext(invocation.requestBody, agentId),
        ...(agentId && agentTools && { agent: { id: agentId, tools: agentTools } }),
        ...(imageInputMimeTypes !== undefined && invocation.imageInputMimeTypes === undefined
          ? { imageInputMimeTypes }
          : {}),
        ...(fileTransferPolicy !== undefined && invocation.fileTransferPolicy === undefined
          ? { fileTransferPolicy }
          : {}),
        ...(saveMCPFile !== undefined && invocation.saveMCPFile === undefined
          ? { saveMCPFile }
          : {}),
        ...(detectMCPFileType !== undefined && invocation.detectMCPFileType === undefined
          ? { detectMCPFileType }
          : {}),
        ...(reserveMCPFileDestination !== undefined &&
        invocation.reserveMCPFileDestination === undefined
          ? { reserveMCPFileDestination }
          : {}),
        ...(sandboxDirectory !== undefined && invocation.sandboxDirectory === undefined
          ? { sandboxDirectory }
          : {}),
      }),
  });
}

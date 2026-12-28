import { Constants } from 'librechat-data-provider';
import { AsyncLocalStorage } from 'node:async_hooks';
import { DynamicStructuredTool } from '@librechat/agents/langchain/tools';
import type { Agent, TEphemeralAgent } from 'librechat-data-provider';
import type { LCTool } from '@librechat/agents';
import type { Logger } from 'winston';
import type {
  MCPInstructionsOptions,
  MCPLookupUser,
  ParsedServerConfig,
  RequestScopedMCPConnectionStore,
} from '~/mcp/types';
import type { MCPClientCapabilityProfile } from '~/mcp/capabilities';
import type { MCPManager } from '~/mcp/MCPManager';
import { captureConfiguredAdditionalInstructions } from './instructionTail';
import { ContextPartKeys, contributeContext } from './systemParts';
import { getMCPSignInRunner } from '~/mcp/signin';

/**
 * Agent type with optional tools array that can contain DynamicStructuredTool or string.
 * For context operations, we only require id and instructions, other Agent fields are optional.
 */
export type AgentWithTools = Pick<Agent, 'id'> &
  Partial<Omit<Agent, 'id' | 'tools'>> & {
    tools?: Array<DynamicStructuredTool | string>;
    /** Serializable tool definitions for event-driven mode */
    toolDefinitions?: LCTool[];
    requestScopedConnections?: RequestScopedMCPConnectionStore;
  };

/**
 * Extracts unique MCP server names from an agent's tools or tool definitions.
 * Supports both full tool instances (tools) and serializable definitions (toolDefinitions).
 * @param agent - The agent with tools and/or tool definitions
 * @returns Array of unique MCP server names
 */
export function extractMCPServers(agent: AgentWithTools): string[] {
  const mcpServers = new Set<string>();

  /** Check tool instances (non-event-driven mode) */
  if (agent?.tools?.length) {
    for (const tool of agent.tools) {
      if (tool instanceof DynamicStructuredTool && tool.name.includes(Constants.mcp_delimiter)) {
        const carried = (tool as { mcpRawServerName?: string }).mcpRawServerName;
        const serverName = carried ?? tool.name.split(Constants.mcp_delimiter).pop();
        if (serverName) {
          mcpServers.add(serverName);
        }
      }
    }
  }

  /** Check tool definitions (event-driven mode) */
  if (agent?.toolDefinitions?.length) {
    for (const toolDef of agent.toolDefinitions) {
      /** A sign-in tool stands for a server none of whose tools are here to give guidance on. */
      if (toolDef.name?.includes(Constants.mcp_delimiter) && !getMCPSignInRunner(toolDef)) {
        const serverName = toolDef.serverName ?? toolDef.name.split(Constants.mcp_delimiter).pop();
        if (serverName) {
          mcpServers.add(serverName);
        }
      }
    }
  }

  return Array.from(mcpServers);
}

/**
 * Fetches MCP instructions for the given server names.
 * @param {string[]} mcpServers - Array of MCP server names
 * @param {MCPManager} mcpManager - MCP manager instance
 * @param {Logger} [logger] - Optional logger instance
 * @param {MCPLookupUser} [user] - The acting user; servers hidden from them are left out
 * @returns {Promise<string>} MCP instructions string, empty if none
 */
export async function getMCPInstructionsForServers(
  mcpServers: string[],
  mcpManager: MCPManager,
  logger?: Logger,
  configServers?: Record<string, ParsedServerConfig>,
  user?: MCPLookupUser,
  options?: MCPInstructionsOptions,
): Promise<string> {
  if (!mcpServers.length) {
    return '';
  }
  try {
    const mcpInstructions = options
      ? await mcpManager.formatInstructionsForContext(mcpServers, configServers, user, options)
      : await mcpManager.formatInstructionsForContext(mcpServers, configServers, user);
    if (mcpInstructions && logger) {
      logger.debug('[AgentContext] Fetched MCP instructions', {
        serverCount: mcpServers.length,
      });
    }
    return mcpInstructions || '';
  } catch {
    if (logger) {
      logger.error('[AgentContext] Failed to get MCP instructions');
    }
    return '';
  }
}

type ResolveMCPConfig = () => Promise<Record<string, ParsedServerConfig>>;

/** Keep the originating request's async context even if a lazy agent is prepared later. */
export function createMCPConfigResolver(resolve: ResolveMCPConfig): ResolveMCPConfig {
  const load = AsyncLocalStorage.bind(resolve);
  let pending: ReturnType<ResolveMCPConfig> | undefined;
  return () => (pending ??= load());
}

/** Overlap config resolution with independent work when a loaded agent already needs it. */
export function prefetchMCPConfig(
  agents: Iterable<AgentWithTools | undefined>,
  resolve: ResolveMCPConfig,
): ReturnType<ResolveMCPConfig> | undefined {
  for (const agent of agents) {
    if (agent?.id && extractMCPServers(agent).length > 0) {
      return resolve();
    }
  }
}

/**
 * Builds stable instructions for an agent by combining agent-specific context and MCP context.
 * Order: baseInstructions -> mcpInstructions
 *
 * @param {Object} params
 * @param {string} [params.baseInstructions] - Agent's base instructions
 * @param {string} [params.mcpInstructions] - Agent's MCP server instructions
 * @returns {string | undefined} Combined instructions, or undefined if empty
 */
export function buildAgentInstructions({
  baseInstructions,
  mcpInstructions,
}: {
  baseInstructions?: string;
  mcpInstructions?: string;
}): string | undefined {
  const parts = [baseInstructions, mcpInstructions].filter(Boolean);
  const combined = parts.join('\n\n').trim();
  return combined || undefined;
}

/** Request-scoped context for the system tail, from `AgentClient.buildMessages`. */
export interface AgentRunContext {
  /** Context retrieved for the current message (RAG). */
  rag?: string;
  /** Formatted memory the agent may see. */
  memory?: string;
  /** Extracted text of the agent's own context files. */
  agentFiles?: string;
  /** Servers whose instructions to add; `[]` when the turn context renders them from its anchor. */
  mcpServers?: string[];
}

/**
 * Applies run context and MCP instructions to an agent's configuration.
 * Mutates the agent object in place.
 *
 * @param {Object} params
 * @param {Agent} params.agent - The agent to update
 * @param {AgentRunContext} [params.runContext] - Request-scoped context for the system tail
 * @param {MCPManager} params.mcpManager - MCP manager instance
 * @param {Object} [params.ephemeralAgent] - Retained for caller compatibility; MCP instruction selection follows loaded tools only
 * @param {string} [params.agentId] - Agent ID for logging
 * @param {Logger} [params.logger] - Optional logger instance
 * @param {MCPLookupUser} [params.user] - The acting user, whose hidden MCP servers contribute no instructions
 * @returns {Promise<void>}
 */
export async function applyContextToAgent({
  agent,
  runContext = {},
  mcpManager,
  agentId,
  logger,
  configServers,
  resolveMCPConfig,
  user,
  requestScopedConnections,
  capabilityProfile,
}: {
  agent: AgentWithTools;
  runContext?: AgentRunContext;
  mcpManager: MCPManager;
  ephemeralAgent?: TEphemeralAgent;
  agentId?: string;
  logger?: Logger;
  configServers?: Record<string, ParsedServerConfig>;
  resolveMCPConfig?: ResolveMCPConfig;
  user?: MCPLookupUser;
  requestScopedConnections?: RequestScopedMCPConnectionStore;
  capabilityProfile?: MCPClientCapabilityProfile;
}): Promise<void> {
  const baseInstructions = agent.instructions || '';
  captureConfiguredAdditionalInstructions(agent);
  contributeContext(agent, ContextPartKeys.rag, runContext.rag);
  contributeContext(agent, ContextPartKeys.memory, runContext.memory);
  contributeContext(agent, ContextPartKeys.agentFiles, runContext.agentFiles);

  try {
    const mcpServers = runContext.mcpServers ?? extractMCPServers(agent);
    const resolvedRequestConnections = requestScopedConnections ?? agent.requestScopedConnections;
    const ownsSecrets = !!agent.secret_tools?.length;
    const instructionOptions: MCPInstructionsOptions | undefined =
      resolvedRequestConnections != null || capabilityProfile != null || ownsSecrets
        ? {
            ...(ownsSecrets && { agent }),
            ...(resolvedRequestConnections != null && {
              requestScopedConnections: resolvedRequestConnections,
            }),
            agentId: agentId ?? agent.id,
            ...(capabilityProfile != null && { capabilityProfile }),
          }
        : undefined;
    const mcpInstructions = await getMCPInstructionsForServers(
      mcpServers,
      mcpManager,
      logger,
      configServers ??
        (mcpServers.length && resolveMCPConfig ? await resolveMCPConfig() : undefined),
      user,
      instructionOptions,
    );

    agent.instructions = buildAgentInstructions({
      baseInstructions,
      mcpInstructions,
    });

    if (agentId && logger) {
      logger.debug('[AgentContext] Applied context to agent');
    }
  } catch {
    agent.instructions = buildAgentInstructions({
      baseInstructions,
      mcpInstructions: '',
    });

    if (logger) {
      logger.error('[AgentContext] Failed to apply context; using base instructions only');
    }
  }
}

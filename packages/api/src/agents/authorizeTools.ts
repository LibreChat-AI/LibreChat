import { logger } from '@librechat/data-schemas';
import {
  Tools,
  Constants,
  isActionTool,
  splitMCPToolKey,
  AgentCapabilities,
  isAgentToolResourceKey,
  buildServerNameAliases,
} from 'librechat-data-provider';
import type { AgentMCPGrant } from '@librechat/data-schemas';
import type { ParsedServerConfig } from '~/mcp/types';
import { findShadowedServerNames } from '~/mcp/utils';
import { recordAgentMCPGrant } from './grants';

const systemTools = new Set<string>([
  Tools.execute_code,
  Tools.file_search,
  Tools.web_search,
  Tools.memory,
  AgentCapabilities.agent_builder,
  AgentCapabilities.artifact_tools,
  AgentCapabilities.schedule,
  AgentCapabilities.subscribe,
]);

export interface AgentToolAuthorization {
  tools: string[];
  userId: string;
  role?: string;
  user?: { id: string; role?: string };
  mcpPermissionContext?: {
    canUseServers: (user?: { id: string; role?: string }) => Promise<boolean>;
  };
  availableTools: Record<string, unknown>;
  /** Tools already on the agent, kept while the registry is down or an agent alone conveys them. */
  existingTools?: string[];
  hiddenSavedTools?: ReadonlySet<string>;
  /** The tools go to a new agent, so `existingTools` need direct server access like any other. */
  copied?: boolean;
  configServers?: Record<string, ParsedServerConfig>;
  resolvedServerNames?: Set<string>;
  resolvedServerGrants?: Map<string, AgentMCPGrant>;
  admitMCPTool?: (
    tool: string,
    serverName: string,
    config: ParsedServerConfig | undefined,
  ) => Promise<boolean>;
}

export interface AgentToolAuthorizationDeps {
  getAllServerConfigs: (
    userId: string,
    configServers?: Record<string, ParsedServerConfig>,
    role?: string,
  ) => Promise<Record<string, ParsedServerConfig>>;
  canUseServers: (user?: { id: string; role?: string }) => Promise<boolean>;
}

/** Runtime additions need direct access, even when an agent already conveys use of the server. */
export function filterDirectMcpToolAttachments(
  tools: string[],
  configs: Record<string, ParsedServerConfig>,
): string[] {
  const serverNames = Object.keys(configs);
  const aliases = buildServerNameAliases(serverNames);
  const spellings = [...serverNames, ...aliases.keys()];
  const shadowed = findShadowedServerNames(serverNames);
  return tools.filter((tool) => {
    const [, name] = splitMCPToolKey(tool, spellings);
    if (!name) return false;
    const server = Object.prototype.hasOwnProperty.call(configs, name) ? name : aliases.get(name);
    return (
      server != null &&
      !shadowed.has(server) &&
      Object.prototype.hasOwnProperty.call(configs, server) &&
      configs[server].consumeOnly !== true
    );
  });
}

/** Resolve authorized tool keys and store only the identities resolved against the same registry. */
export async function authorizeAgentTools(
  input: AgentToolAuthorization,
  deps: AgentToolAuthorizationDeps,
): Promise<string[]> {
  const {
    tools,
    userId,
    role,
    user,
    mcpPermissionContext,
    availableTools,
    existingTools,
    copied,
    configServers,
    resolvedServerNames,
    resolvedServerGrants,
    admitMCPTool,
  } = input;
  const filtered: string[] = [];
  let configs: Record<string, ParsedServerConfig> | undefined;
  let aliases = new Map<string, string>();
  let shadowed = new Set<string>();
  let unavailable = false;
  const existing = existingTools?.length ? new Set(existingTools) : null;
  const hasMCP = tools.some((tool) => tool?.includes(Constants.mcp_delimiter));
  const canUse = hasMCP
    ? await (mcpPermissionContext
        ? mcpPermissionContext.canUseServers(user)
        : deps.canUseServers(user))
    : true;
  let loggedDenied = false;
  const pending: Array<{
    position: number;
    tool: string;
    name: string;
    admitted: Promise<boolean>;
  }> = [];

  for (const tool of tools) {
    const action = typeof tool === 'string' && isActionTool(tool);
    const mcp = tool?.includes(Constants.mcp_delimiter) && !action;
    if (!mcp) {
      if (
        Object.prototype.hasOwnProperty.call(availableTools, tool) ||
        input.hiddenSavedTools?.has(tool) ||
        systemTools.has(tool) ||
        /** Attaching a file records its resource name in `tools`; the name alone loads no tool. */
        isAgentToolResourceKey(tool) ||
        action
      )
        filtered.push(tool);
      continue;
    }
    if (!canUse) {
      if (!loggedDenied) {
        logger.warn(`[filterAuthorizedTools] User ${userId} lacks MCP server use permission`);
        loggedDenied = true;
      }
      continue;
    }

    if (configs === undefined) {
      try {
        configs = (await deps.getAllServerConfigs(userId, configServers, role)) ?? {};
      } catch {
        logger.warn('[filterAuthorizedTools] MCP registry unavailable, filtering all MCP tools');
        configs = {};
        unavailable = true;
      }
      aliases = buildServerNameAliases(Object.keys(configs));
      shadowed = findShadowedServerNames(Object.keys(configs));
    }

    const [, normalized] = splitMCPToolKey(tool, [...aliases.keys()]);
    const name = (normalized ? aliases.get(normalized) : undefined) ?? normalized;
    if (!name) {
      logger.warn(
        `[filterAuthorizedTools] Rejected malformed MCP tool key "${tool}" for user ${userId}`,
      );
      continue;
    }
    if (unavailable && existing?.has(tool)) {
      filtered.push(tool);
      continue;
    }
    if (!Object.prototype.hasOwnProperty.call(configs, name)) {
      logger.warn(
        `[filterAuthorizedTools] Rejected MCP tool "${tool}" — server "${name}" not accessible to user ${userId}`,
      );
      continue;
    }
    if (shadowed.has(name)) {
      logger.warn(
        `[filterAuthorizedTools] Rejected MCP tool "${tool}" — server "${name}" is shadowed by a name collision; rename one server to use it`,
      );
      continue;
    }
    if (configs[name].consumeOnly && (copied || !existing?.has(tool))) {
      logger.warn(
        `[filterAuthorizedTools] Rejected MCP tool "${tool}" — user ${userId} reaches server "${name}" only through an agent`,
      );
      continue;
    }
    if (admitMCPTool) {
      pending.push({
        position: filtered.length,
        tool,
        name,
        admitted: admitMCPTool(tool, name, configs[name]),
      });
      filtered.push(tool);
      continue;
    }
    resolvedServerNames?.add(name);
    recordAgentMCPGrant(resolvedServerGrants, name, configs[name]);
    filtered.push(tool);
  }

  if (pending.length === 0) return filtered;
  const results = await Promise.all(pending.map(({ admitted }) => admitted));
  const rejected = new Set<number>();
  pending.forEach(({ position, tool, name }, index) => {
    if (results[index]) {
      resolvedServerNames?.add(name);
      recordAgentMCPGrant(resolvedServerGrants, name, configs?.[name]);
      return;
    }
    logger.warn(
      `[filterAuthorizedTools] Rejected MCP tool "${tool}" — no live access to server "${name}" for user ${userId} outside the agent being changed`,
    );
    rejected.add(position);
  });
  return rejected.size ? filtered.filter((_, index) => !rejected.has(index)) : filtered;
}

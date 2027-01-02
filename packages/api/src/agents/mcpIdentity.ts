import {
  Constants,
  splitMCPToolKey,
  normalizeServerName,
  resolveDisplayToolCall,
} from 'librechat-data-provider';
import type { ReachableAgent } from './traversal';
import { collectReachableAgents } from './traversal';

interface McpToolDefinitionLike {
  name?: string;
  serverName?: string;
}

interface McpRegisteredToolLike {
  name?: string;
  mcpRawServerName?: string;
}

export interface McpIdentityAgent extends ReachableAgent<McpIdentityAgent> {
  accessibleMcpServerNames?: readonly string[];
  historicalMcpServerNames?: readonly string[];
  toolDefinitions?: readonly McpToolDefinitionLike[];
  toolRegistry?: Iterable<readonly [string, unknown]> | Record<string, unknown>;
  mcpAvailableTools?: Record<string, Record<string, { function?: unknown } | undefined>>;
}

export interface PersistedMcpToolCall {
  name?: string;
  args?: unknown;
  mcpServerName?: string;
  subagent_content?: PersistedMcpContentPart[];
}

export interface PersistedMcpContentPart {
  tool_call?: PersistedMcpToolCall;
}

export interface StampMcpServerIdentitiesParams {
  contentParts?: PersistedMcpContentPart[];
  roots: readonly (McpIdentityAgent | null | undefined)[];
}

export interface McpServerNameResolveContext {
  toolRegistry?: {
    get?: (toolName: string) => McpRegisteredToolLike | undefined;
  };
  mcpAvailableTools?: Record<string, Record<string, { function?: unknown } | undefined>>;
}

export interface ResolveResponseMcpServerNamesParams {
  response: {
    output?: readonly { type?: string; call_id?: string; name?: string }[];
    tools?: readonly { type?: string; name?: string }[];
  };
  roots: readonly (McpIdentityAgent | null | undefined)[];
  liveServerNames?: ReadonlyMap<string, string> | Readonly<Record<string, string>>;
}

export interface ResolveInputMcpServerNamesParams {
  content: unknown;
  roots: readonly (McpIdentityAgent | null | undefined)[];
  excludeToolNames?: ReadonlySet<string>;
}

function iterToolRegistry(
  registry: McpIdentityAgent['toolRegistry'],
): Iterable<readonly [string, unknown]> {
  if (registry == null || typeof registry !== 'object') {
    return [];
  }
  if (typeof (registry as { [Symbol.iterator]?: unknown })[Symbol.iterator] === 'function') {
    return registry as Iterable<readonly [string, unknown]>;
  }
  return Object.entries(registry as Record<string, unknown>);
}

export function buildMcpIdentityMaps(roots: readonly (McpIdentityAgent | null | undefined)[]): {
  serverByToolName: Map<string, string>;
  knownNames: string[];
} {
  const serverByToolName = new Map<string, string>();
  const boundaryNames = new Set<string>();
  for (const agent of collectReachableAgents(roots)) {
    for (const rawName of [
      ...(agent.accessibleMcpServerNames ?? []),
      ...(agent.historicalMcpServerNames ?? []),
    ]) {
      boundaryNames.add(rawName);
      boundaryNames.add(normalizeServerName(rawName));
    }
    for (const [serverName, tools] of Object.entries(agent.mcpAvailableTools ?? {})) {
      boundaryNames.add(serverName);
      boundaryNames.add(normalizeServerName(serverName));
      for (const [toolName, toolDef] of Object.entries(tools ?? {})) {
        if (toolDef?.function) {
          serverByToolName.set(toolName, serverName);
        }
      }
    }
    for (const definition of agent.toolDefinitions ?? []) {
      if (typeof definition.name === 'string' && typeof definition.serverName === 'string') {
        serverByToolName.set(definition.name, definition.serverName);
      }
    }
    for (const [name, tool] of iterToolRegistry(agent.toolRegistry)) {
      const rawServerName = (tool as McpRegisteredToolLike | null | undefined)?.mcpRawServerName;
      if (typeof rawServerName === 'string') {
        serverByToolName.set(name, rawServerName);
      }
    }
  }
  return { serverByToolName, knownNames: [...boundaryNames] };
}

function resolvePersistedServerName(
  name: string,
  existing: string | undefined,
  serverByToolName: Map<string, string>,
  knownNames: string[],
): string | undefined {
  let serverName = existing ?? serverByToolName.get(name);
  if (serverName == null && name.includes(Constants.mcp_delimiter)) {
    const [toolName, parsedServerName] = splitMCPToolKey(name, knownNames);
    if (toolName && parsedServerName) {
      serverName = parsedServerName;
    }
  }
  return typeof serverName === 'string' && serverName.length > 0
    ? normalizeServerName(serverName)
    : undefined;
}

/**
 * Stamps durable MCP server identities onto persisted native tool calls.
 *
 * Exact execution metadata wins. Tool registries, definitions, and catalogs
 * provide a server-owned fallback, followed by boundary-aware parsing for
 * legacy calls.
 */
export function stampMcpServerIdentities({
  contentParts,
  roots,
}: StampMcpServerIdentitiesParams): void {
  if (!Array.isArray(contentParts)) {
    return;
  }

  const { serverByToolName, knownNames } = buildMcpIdentityMaps(roots);
  const stampPart = (part: PersistedMcpContentPart): void => {
    const toolCall = part?.tool_call;
    if (!toolCall || typeof toolCall.name !== 'string') {
      return;
    }
    const serverName = resolvePersistedServerName(
      resolveDisplayToolCall(toolCall).name ?? toolCall.name,
      toolCall.mcpServerName,
      serverByToolName,
      knownNames,
    );
    if (serverName != null) {
      toolCall.mcpServerName = serverName;
    }
    toolCall.subagent_content?.forEach(stampPart);
  };

  contentParts.forEach(stampPart);
}

/**
 * Resolves an MCP server name from a per-agent tool context map, matching the
 * chat path lookup in `initialize.js` / `callbacks.js`.
 */
export function createMcpServerNameResolver(
  agentToolContexts: Map<string, McpServerNameResolveContext | undefined>,
): (toolName: string, agentId?: string) => string | undefined {
  return (toolName, agentId) => {
    if (typeof toolName !== 'string' || typeof agentId !== 'string') {
      return undefined;
    }
    const context = agentToolContexts.get(agentId);
    const registered = context?.toolRegistry?.get?.(toolName);
    if (typeof registered?.mcpRawServerName === 'string') {
      return normalizeServerName(registered.mcpRawServerName);
    }
    for (const [serverName, tools] of Object.entries(context?.mcpAvailableTools ?? {})) {
      if (tools?.[toolName]?.function) {
        return normalizeServerName(serverName);
      }
    }
    return undefined;
  };
}

function readLiveServerName(
  liveServerNames: ReadonlyMap<string, string> | Readonly<Record<string, string>> | undefined,
  callId: string,
): string | undefined {
  if (!liveServerNames) {
    return undefined;
  }
  if (liveServerNames instanceof Map) {
    return liveServerNames.get(callId);
  }
  const value = (liveServerNames as Readonly<Record<string, string>>)[callId];
  return typeof value === 'string' ? value : undefined;
}

/**
 * Resolves durable MCP server identities for server-executed `function_call`
 * items on a Responses API output, skipping caller-declared client tools.
 */
export function resolveResponseMcpServerNames({
  response,
  roots,
  liveServerNames,
}: ResolveResponseMcpServerNamesParams): Record<string, string> | undefined {
  const output = response.output;
  if (!Array.isArray(output) || output.length === 0) {
    return undefined;
  }
  const clientTools = new Set(
    response.tools?.flatMap((tool) =>
      tool.type === 'function' && typeof tool.name === 'string' ? [tool.name] : [],
    ),
  );
  const { serverByToolName, knownNames } = buildMcpIdentityMaps(roots);
  const resolved: Record<string, string> = {};
  for (const item of output) {
    if (
      item?.type !== 'function_call' ||
      typeof item.call_id !== 'string' ||
      item.call_id.length === 0 ||
      typeof item.name !== 'string' ||
      item.name.length === 0 ||
      clientTools.has(item.name)
    ) {
      continue;
    }
    const serverName = resolvePersistedServerName(
      item.name,
      readLiveServerName(liveServerNames, item.call_id),
      serverByToolName,
      knownNames,
    );
    if (serverName) {
      resolved[item.call_id] = serverName;
    }
  }
  return Object.keys(resolved).length > 0 ? resolved : undefined;
}

/**
 * Resolves server-owned MCP identities for replayed tool calls in Responses
 * input content without guessing ambiguous delimiter-bearing caller names.
 */
export function resolveInputMcpServerNames({
  content,
  roots,
  excludeToolNames,
}: ResolveInputMcpServerNamesParams): Record<string, string> | undefined {
  if (!Array.isArray(content) || content.length === 0) {
    return undefined;
  }
  const { serverByToolName } = buildMcpIdentityMaps(roots);
  const resolved: Record<string, string> = {};
  for (const part of content) {
    if (part == null || typeof part !== 'object' || !('tool_call' in part)) {
      continue;
    }
    const toolCall = (part as { tool_call?: { id?: unknown; name?: unknown } }).tool_call;
    if (
      !toolCall ||
      typeof toolCall.id !== 'string' ||
      toolCall.id.length === 0 ||
      typeof toolCall.name !== 'string' ||
      excludeToolNames?.has(toolCall.name) === true
    ) {
      continue;
    }
    const serverName = serverByToolName.get(toolCall.name);
    if (typeof serverName === 'string' && serverName.length > 0) {
      resolved[toolCall.id] = normalizeServerName(serverName);
    }
  }
  return Object.keys(resolved).length > 0 ? resolved : undefined;
}

import {
  Constants,
  isAgentsEndpoint,
  isEphemeralAgentId,
  specOverridesUserToggle,
} from 'librechat-data-provider';
import type {
  MCPServersListResponse,
  TStartupConfig,
  TConversation,
} from 'librechat-data-provider';
import { getModelSpec } from '~/utils';

export const MCP_SEARCH_PARAM = 'mcp';

/**
 * Parses one or more `mcp` query parameters (comma-separated server names) into a
 * deduplicated list preserving order. Empty or whitespace-only entries are ignored.
 */
export function parseMcpQueryParam(searchParams: URLSearchParams): string[] {
  const seen = new Set<string>();
  const names: string[] = [];
  for (const raw of searchParams.getAll(MCP_SEARCH_PARAM)) {
    for (const part of raw.split(',')) {
      const name = part.trim();
      if (name && !seen.has(name)) {
        seen.add(name);
        names.push(name);
      }
    }
  }
  return names;
}

/**
 * Filters requested server names against the chat-selectable subset returned by
 * `/api/mcp/servers` (same `chatMenu !== false && !consumeOnly` gate as `useMCPServerManager`).
 */
export function filterSelectableMcpServers(
  requested: readonly string[],
  loadedServers: MCPServersListResponse | undefined,
): string[] {
  if (!loadedServers || requested.length === 0) {
    return [];
  }
  const selectable = new Set<string>();
  for (const [serverName, metadata] of Object.entries(loadedServers)) {
    if (metadata != null && metadata.chatMenu !== false && !metadata.consumeOnly) {
      selectable.add(serverName);
    }
  }
  return requested.filter((name) => selectable.has(name));
}

/**
 * Resolves the MCP server names to preselect for a new conversation, or `null`
 * when the URL parameter does not apply (existing chat, saved agent, hidden or
 * spec-overridden badge row, or no accessible selectable servers).
 */
export function resolveUrlMcpSelection({
  requested,
  loadedServers,
  conversation,
  startupConfig,
}: {
  requested: readonly string[];
  loadedServers: MCPServersListResponse | undefined;
  conversation: TConversation | null | undefined;
  startupConfig: TStartupConfig | undefined;
}): string[] | null {
  if (!conversation || requested.length === 0) {
    return null;
  }
  const conversationId = conversation.conversationId ?? Constants.NEW_CONVO;
  if (conversationId !== Constants.NEW_CONVO) {
    return null;
  }
  const endpoint = conversation.endpointType ?? conversation.endpoint;
  if (
    isAgentsEndpoint(endpoint) ||
    (conversation.agent_id != null &&
      conversation.agent_id !== '' &&
      !isEphemeralAgentId(conversation.agent_id))
  ) {
    return null;
  }
  const modelSpec = getModelSpec({ specName: conversation.spec, startupConfig });
  if (modelSpec?.hideBadgeRow === true || specOverridesUserToggle(modelSpec, 'mcp')) {
    return null;
  }
  const valid = filterSelectableMcpServers(requested, loadedServers);
  if (valid.length === 0) {
    return null;
  }
  if (modelSpec?.mcpServers?.length) {
    return Array.from(new Set([...modelSpec.mcpServers, ...valid]));
  }
  return valid;
}

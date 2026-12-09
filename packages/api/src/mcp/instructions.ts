import type { MCPInstructionsOptions, MCPLookupUser, ParsedServerConfig } from '~/mcp/types';
import { MCPServersRegistry } from '~/mcp/registry/MCPServersRegistry';
import { sortNames } from '~/agents/promptCache';
import { MCPManager } from '~/mcp/MCPManager';

/**
 * The instructions of the named MCP servers, in server-name order, read as the MCP manager reads
 * them for the system prompt (configured text, or the live connection's for `serverInstructions:
 * true`). Servers without instructions, and the librechat.yaml servers hidden from `user`, are
 * left out.
 */
export async function getMCPServerInstructions(
  serverNames: readonly string[],
  configServers?: Record<string, ParsedServerConfig>,
  user?: MCPLookupUser | null,
  options?: MCPInstructionsOptions,
): Promise<Record<string, string>> {
  return MCPManager.getInstance().getInstructions(
    sortNames(serverNames),
    configServers,
    user ?? undefined,
    options,
  );
}

/**
 * The librechat.yaml MCP servers hidden from `user`. Hiding is an access boundary, so a failed
 * read propagates; only a process without an MCP registry has nothing to hide.
 */
export async function getHiddenMCPServerNames(
  user?: MCPLookupUser | null,
): Promise<ReadonlySet<string>> {
  let registry: MCPServersRegistry;
  try {
    registry = MCPServersRegistry.getInstance();
  } catch {
    return new Set();
  }
  return registry.getUserHiddenServerNames(user ?? undefined);
}

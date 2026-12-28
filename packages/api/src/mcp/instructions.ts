import type {
  MCPInstructionsOptions,
  MCPServerLookupOptions,
  ParsedServerConfig,
  MCPLookupUser,
} from '~/mcp/types';
import { sortNames } from '~/agents/promptCache';

export interface MCPInstructionsSource {
  getInstructions(
    serverNames?: string[],
    configServers?: Record<string, ParsedServerConfig>,
    user?: MCPLookupUser,
    options?: MCPInstructionsOptions,
  ): Promise<Record<string, string>>;
}

export interface MCPAccessSource {
  getUserHiddenServerNames(user?: MCPLookupUser): Promise<ReadonlySet<string>>;
  getAllServerConfigs(
    userId?: string,
    configServers?: Record<string, ParsedServerConfig>,
    userRole?: string,
    options?: MCPServerLookupOptions,
  ): Promise<Record<string, ParsedServerConfig>>;
}

/**
 * The instructions of the named MCP servers, in server-name order, read as the MCP manager reads
 * them for the system prompt (configured text, or the live connection's for `serverInstructions:
 * true`). Servers without instructions, and the librechat.yaml servers hidden from `user`, are
 * left out.
 */
export async function getMCPServerInstructions(
  manager: MCPInstructionsSource,
  serverNames: readonly string[],
  configServers?: Record<string, ParsedServerConfig>,
  user?: MCPLookupUser | null,
  options?: MCPInstructionsOptions,
): Promise<Record<string, string>> {
  return manager.getInstructions(sortNames(serverNames), configServers, user ?? undefined, options);
}

/**
 * The librechat.yaml MCP servers hidden from `user`. Hiding is an access boundary, so a failed
 * read propagates; only an absent registry has nothing to hide.
 */
export async function getHiddenMCPServerNames(
  registry: Pick<MCPAccessSource, 'getUserHiddenServerNames'> | undefined,
  user?: MCPLookupUser | null,
): Promise<ReadonlySet<string>> {
  if (registry == null) {
    return new Set();
  }
  return registry.getUserHiddenServerNames(user ?? undefined);
}

/**
 * All MCP server names currently accessible to `user` (YAML, DB, and config overlays, minus
 * hidden servers). Used to detect removed or ACL-revoked anchored MCP servers so their schemas
 * and instructions leave the prompt and re-anchor the segment. Returns undefined only when no
 * MCP registry is supplied; read failures propagate so access checks fail closed.
 */
export async function getAccessibleMCPServerNames(
  registry: Pick<MCPAccessSource, 'getAllServerConfigs'> | undefined,
  user?: MCPLookupUser | null,
  configServers?: Record<string, ParsedServerConfig>,
): Promise<ReadonlySet<string> | undefined> {
  if (!user?.id || registry == null) {
    return undefined;
  }
  const configs = await registry.getAllServerConfigs(user.id, configServers, user.role, {
    idOnTheSource: user.idOnTheSource,
  });
  return new Set(Object.keys(configs));
}

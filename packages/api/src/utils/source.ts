/**
 * Provenance marker for MCP servers contributed by an Agent Plugins package.
 * Applied by the plugin loader, never by a plugin-authored `mcp.json` — that
 * schema is closed, so a package declaring this field is rejected outright.
 */
export const MCP_PLUGIN_SOURCE = 'plugin';

/**
 * True when a server configuration came from an Agent Plugins package, and so
 * must reach the transport with every placeholder it declared left literal.
 */
export function isPluginSourced(config?: { source?: string } | null): boolean {
  return config?.source === MCP_PLUGIN_SOURCE;
}

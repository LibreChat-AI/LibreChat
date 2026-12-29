import { Constants, normalizeServerName } from 'librechat-data-provider';
import type { AgentInputs, LCTool } from '@librechat/agents';

/** Spreads keep a symbol property; provider payloads and the prompt cache key never see it. */
const serverToolKey: unique symbol = Symbol.for('librechat.mcpServerToolName');

const savedToolAliases = new WeakMap<object, readonly string[]>();

/** Attaches saved pre-cleaning tool keys server-side only (never serialized or sent to models). */
export function bindSavedToolAliases<T extends object>(
  target: T,
  aliases: readonly string[] | undefined,
): T {
  if (aliases && aliases.length > 0) savedToolAliases.set(target, aliases);
  return target;
}

/** Returns any server-side saved pre-cleaning tool keys attached to `target`. */
export const getSavedToolAliases = (target: object): readonly string[] | undefined =>
  savedToolAliases.get(target);

type ServerNamedTool = { [serverToolKey]?: string };

/** Records the server's own name for a tool whose key dropped a redundant server prefix. */
export function bindServerToolName<T extends object>(tool: T, name: string | undefined): T {
  if (name != null) (tool as ServerNamedTool)[serverToolKey] = name;
  return tool;
}

/** The server's own name for a tool, where its key does not tell it. */
export const getServerToolName = (tool: object): string | undefined =>
  (tool as ServerNamedTool)[serverToolKey];

/**
 * The short names a model may call one agent's MCP tools by: the key without its server
 * suffix, and the server's own name where the two differ. A short name that fits two tools,
 * or that is the name of a tool the agent has, stands for nothing.
 */
export function getToolNameAliases(definitions: readonly LCTool[]): AgentInputs['toolNameAliases'] {
  const names = new Set<string>();
  const targets = new Map<string, string | null>();
  for (const definition of definitions) {
    const { name, serverName } = definition;
    names.add(name);
    if (!serverName) continue;
    const suffix = `${Constants.mcp_delimiter}${normalizeServerName(serverName)}`;
    if (!name.endsWith(suffix)) continue;
    const serverToolName = getServerToolName(definition);
    for (const alias of [name.slice(0, -suffix.length), serverToolName]) {
      if (!alias) continue;
      const target = targets.get(alias);
      targets.set(alias, target === undefined || target === name ? name : null);
    }
  }
  const aliases: { alias: string; name: string }[] = [];
  for (const [alias, name] of targets) {
    if (name != null && !names.has(alias)) aliases.push({ alias, name });
  }
  return aliases.length > 0 ? aliases : undefined;
}

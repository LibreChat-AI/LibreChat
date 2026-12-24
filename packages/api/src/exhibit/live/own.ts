import {
  splitMCPToolKey,
  normalizeServerName,
  buildServerNameAliases,
  stripServerNamePrefixes,
} from 'librechat-data-provider';
import type { LCToolRegistry } from '@librechat/agents';
import type { MCPAgentTools } from '~/mcp/apps/scope';
import { getAgentToolNames } from '~/mcp/apps/scope';

/**
 * What an agent has of a server. Nothing of one whose name looks the same as another's in the names
 * of tools: those belong to the other, also when tools are loaded for the agent.
 */
export function namesOf(agent: MCPAgentTools, server: string): readonly string[] | 'all' {
  const holder = buildServerNameAliases([...agent.serverNames, server]).get(
    normalizeServerName(server),
  );
  return holder === server ? getAgentToolNames(agent, server) : [];
}

/**
 * The tools of a server by the names that can be used for them: the server's own, and the shorter
 * one under which a model calls it. For an agent only those that it has, whether they are chosen
 * one by one or with the whole server.
 */
export function findOwnTools(
  catalog: readonly string[],
  server: string,
  agent?: MCPAgentTools,
): Map<string, string> {
  const own = agent ? namesOf(agent, server) : 'all';
  const names = [...stripServerNamePrefixes(catalog, normalizeServerName(server))].filter(
    ([tool, short]) => own === 'all' || own.includes(tool) || own.includes(short),
  );
  /** The server's own names come last, because another tool can have such a short one. */
  return new Map([
    ...names.map(([tool, short]): [string, string] => [short, tool]),
    ...names.map(([tool]): [string, string] => [tool, tool]),
  ]);
}

/** Some models write a tool with this in front, which is how their own instructions list it. */
const NAMESPACE = 'functions.';

/**
 * The server and tool behind a name under which an agent calls a tool. The registry of the run
 * knows the server; a name that it does not have is taken apart. Undefined for a tool of no server.
 */
export function placeTool(
  name: string,
  { keys, serverNames }: MCPAgentTools,
  registry?: LCToolRegistry,
): { server: string; tool: string } | undefined {
  const isGiven = registry?.has(name) || keys.includes(name);
  const key = !isGiven && name.startsWith(NAMESPACE) ? name.slice(NAMESPACE.length) : name;
  const known = registry?.get(key)?.serverName;
  const aliases = buildServerNameAliases(serverNames);
  const names = known ? [normalizeServerName(known), known] : [...aliases.keys(), ...serverNames];
  const [tool, found] = splitMCPToolKey(key, names);
  const server = known ?? (found && (aliases.get(found) ?? found));
  return server ? { server, tool } : undefined;
}

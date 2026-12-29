import {
  Constants,
  normalizeServerName,
  splitMCPToolKey,
  stripAgentIdSuffix,
  stripServerNamePrefix,
  stripServerNamePrefixes,
} from 'librechat-data-provider';

/** An agent's tool keys, with the server names that tell where a key's tool name ends. */
export interface MCPAgentTools {
  keys: readonly string[];
  serverNames: readonly string[];
}

/** The agent whose run opens an App. */
export interface MCPAppAgent {
  id: string;
  tools: MCPAgentTools;
}

/** What an App opened through an agent may reach on its server. */
export interface MCPAppScope {
  agentId: string;
  resourceUri: string;
  /** Tool names as the agent's keys spell them; `all` when it selected the whole server. */
  tools: readonly string[] | 'all';
}

/** Reads a scope back out of a binding. It answers membership only; it never lists its contents. */
export interface MCPAppScopeCheck {
  isAgent(agentId: string): boolean;
  isResource(uri: string): boolean;
  hasTool(name: string): boolean;
}

/** One server's name can end another's, so a key belongs to the longest name that fits it. */
export function getAgentToolNames(
  { keys, serverNames }: MCPAgentTools,
  serverName: string,
): readonly string[] | 'all' {
  const own = [normalizeServerName(serverName), serverName];
  const known = [...serverNames, ...own];
  const names = keys.flatMap((key) => {
    const [name, server] = splitMCPToolKey(key, known);
    return server != null && own.includes(server) ? [name] : [];
  });
  return names.includes(Constants.mcp_all) ? 'all' : names;
}

/** The tool that opened the App always counts as the agent's: the agent has just run it. */
export function createMCPAppScope({
  agent,
  serverName,
  toolName,
  resourceUri,
}: {
  agent?: MCPAppAgent;
  serverName: string;
  toolName: string;
  resourceUri: string;
}): MCPAppScope | undefined {
  if (!agent) {
    return undefined;
  }
  const tools = getAgentToolNames(agent.tools, serverName);
  return {
    agentId: stripAgentIdSuffix(agent.id),
    resourceUri,
    tools: tools === 'all' ? tools : [...tools, toolName],
  };
}

/**
 * Whether a chat keeps the server's name in front of this tool, because the shorter name belongs to
 * another tool of the server. False for a tool that has no shorter name.
 */
export function isShortNameTaken(
  { server, tool }: { server: string; tool: string },
  catalog: readonly string[],
): boolean {
  const key = normalizeServerName(server);
  const short = stripServerNamePrefix(tool, key);
  return short !== tool && stripServerNamePrefixes(catalog, key).get(tool) !== short;
}

/**
 * An agent's keys drop a redundant server-name prefix, so the upstream name is compared under both
 * spellings. The whole catalog decides the short one, because colliding names keep their prefix.
 */
export function isToolInAppScope({
  scope,
  serverName,
  toolName,
  catalog,
}: {
  scope: MCPAppScopeCheck;
  serverName: string;
  toolName: string;
  catalog: Iterable<string>;
}): boolean {
  if (scope.hasTool(toolName)) {
    return true;
  }
  const keyName = stripServerNamePrefixes([...catalog], normalizeServerName(serverName)).get(
    toolName,
  );
  return keyName != null && scope.hasTool(keyName);
}

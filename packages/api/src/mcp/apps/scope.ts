import {
  Constants,
  normalizeServerName,
  stripAgentIdSuffix,
  stripServerNamePrefixes,
} from 'librechat-data-provider';

/** The agent whose run opens an App, with the tool keys saved on it. */
export interface MCPAppAgent {
  id: string;
  tools: readonly string[];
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

function getAgentToolNames(
  tools: readonly string[],
  serverName: string,
): readonly string[] | 'all' {
  const suffixes = [...new Set([normalizeServerName(serverName), serverName])].map(
    (name) => `${Constants.mcp_delimiter}${name}`,
  );
  const names = tools.flatMap((key) => {
    const suffix = suffixes.find((candidate) => key.endsWith(candidate));
    return suffix ? [key.slice(0, -suffix.length)] : [];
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

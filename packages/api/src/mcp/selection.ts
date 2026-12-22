import { Constants, isActionTool } from 'librechat-data-provider';

/** Why an MCP tool call was refused before it reached a server. */
export const MCP_TOOL_NOT_SELECTED = 'mcp_tool_not_selected';

export interface MCPToolSelection {
  toolNames: string[];
  /** The names that are not among the agent's tools. Absent when there are none. */
  mcpRefused?: ReadonlySet<string>;
}

/**
 * Takes the MCP tools that the executing agent was not given out of a batch. A model can name any
 * tool, and the loader would connect to whichever server the name points at.
 *
 * The agent's registry decides, and not its saved keys: those still hold what a schedule's grant,
 * a permission or a name collision took away. An agent without tools has no registry, so without
 * one every MCP tool is refused.
 */
export function splitUnselectedMCPTools(
  requested: readonly string[],
  registry: Pick<ReadonlyMap<string, unknown>, 'has'> | undefined,
): MCPToolSelection {
  const toolNames: string[] = [];
  const refused = new Set<string>();
  for (const name of requested) {
    const isMCP = name.includes(Constants.mcp_delimiter) && !isActionTool(name);
    if (isMCP && registry?.has(name) !== true) refused.add(name);
    else toolNames.push(name);
  }
  return { toolNames, ...(refused.size > 0 && { mcpRefused: refused }) };
}

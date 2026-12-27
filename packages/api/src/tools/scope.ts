import { Constants, isActionTool } from 'librechat-data-provider';
import type { LCTool } from '@librechat/agents';

/** Why a call to a tool that is not an MCP tool was refused before it ran. */
export const TOOL_NOT_SELECTED = 'tool_not_selected';

/** What an agent was given: its registry, and the definitions its model was offered. */
export interface GivenTools {
  toolRegistry?: Pick<ReadonlyMap<string, unknown>, 'has'>;
  toolDefinitions?: readonly Pick<LCTool, 'name'>[];
}

/** Whether an agent was given a tool, by its registry or by what its model was offered. */
export function isGivenTool(name: string, { toolRegistry, toolDefinitions }: GivenTools): boolean {
  return (
    toolRegistry?.has(name) === true ||
    toolDefinitions?.some((definition) => definition.name === name) === true
  );
}

export interface ToolScope {
  toolNames: string[];
  /** The names that the executing agent was not given. Absent when there are none. */
  refused?: ReadonlySet<string>;
}

/**
 * Takes the tools that the executing agent was not given out of a batch. A model can name any
 * tool, and the loader would build whichever one the name points at, such as a built-in tool
 * nobody added to the agent.
 *
 * A tool is given when it is in the agent's registry, which holds deferred tools whether or not a
 * search found them, or among the definitions its model was offered: an agent with no tools of
 * its own has no registry, but can still be offered skills, memory or file tools. A name that
 * exists nowhere is refused the same way, so the answer does not tell the model what exists.
 *
 * Action functions are held to the agent's tool list one by one. The registry has them by the name
 * the model is offered, whichever spelling of the domain the list was saved with.
 *
 * MCP tools are refused by `splitUnselectedMCPTools`. `check_background_task` is added to the
 * definitions of a run's agents after their tools were prepared, and the executor answers it from
 * the run's own tasks.
 */
export function splitUngivenTools(
  requested: readonly string[],
  { toolRegistry, toolDefinitions }: GivenTools,
): ToolScope {
  const toolNames: string[] = [];
  const refused = new Set<string>();
  let offered: Set<string> | undefined;
  for (const name of requested) {
    if (
      (name.includes(Constants.mcp_delimiter) && !isActionTool(name)) ||
      name === Constants.CHECK_BACKGROUND_TASK ||
      toolRegistry?.has(name) === true
    ) {
      toolNames.push(name);
      continue;
    }
    offered ??= new Set(toolDefinitions?.map((definition) => definition.name));
    if (offered.has(name)) toolNames.push(name);
    else refused.add(name);
  }
  return { toolNames, ...(refused.size > 0 && { refused }) };
}

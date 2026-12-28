import { matchesQuery } from '@librechat/agents';
import { Constants } from 'librechat-data-provider';

const PREFIX = 'mcp__';
const COMPLETE = /^mcp__.+?__.+$/;
const FOREIGN = /[^a-zA-Z0-9_-]/g;

/** The names that a matcher may use for an MCP server, by the name it has in LibreChat. */
export type ServerNames = (server: string) => readonly string[];

/** Whether a matcher names MCP tools as Claude does, `mcp__<server>__<tool>`. */
export const namesMcpTools = (matcher: string | undefined): matcher is string =>
  matcher?.includes(PREFIX) === true;

/** An exact name such as `mcp__github`, which fits no tool of that server in Claude either. */
export const findPartialName = (names: readonly string[]): string | undefined =>
  names.find((name) => name.startsWith(PREFIX) && !COMPLETE.test(name));

/**
 * The names Claude would give to a tool that is `<tool>_mcp_<server>` in LibreChat. Both parts can
 * contain the delimiter, so every place where the name can be split counts.
 */
function claudeNames(toolName: string, servers?: ServerNames): string[] {
  const delimiter = Constants.mcp_delimiter;
  const names: string[] = [];
  for (let at = toolName.indexOf(delimiter); at !== -1; at = toolName.indexOf(delimiter, at + 1)) {
    const tool = toolName.slice(0, at);
    const server = toolName.slice(at + delimiter.length);
    for (const name of new Set([server, ...(servers?.(server) ?? [])])) {
      names.push(`${PREFIX}${name.replace(FOREIGN, '_')}__${tool.replace(FOREIGN, '_')}`);
    }
  }
  return names;
}

/**
 * The name under which a matcher fits a tool, given the names the tool has in LibreChat.
 * `undefined` when it does not fit.
 */
export function findFittingName(
  matcher: string | undefined,
  toolNames: readonly string[],
  servers?: ServerNames,
): string | undefined {
  const fits = (name: string): boolean => matchesQuery(matcher, name);
  const own = toolNames.find(fits);
  if (own !== undefined || !namesMcpTools(matcher)) {
    return own;
  }
  return toolNames.flatMap((name) => claudeNames(name, servers)).find(fits);
}

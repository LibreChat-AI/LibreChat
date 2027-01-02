import type { ConfirmRunGrant, FollowAccess, KeepRunGrant, RunGrantView } from './types/runGrant';
import { Constants, AgentCapabilities, splitMCPToolKey, buildServerNameAliases } from './config';
import { MAX_RUN_GRANT_ITEM_LENGTH } from './types/runGrant';
import { isActionTool, Tools } from './types/tools';

/** What one entry of a grant's list of tools stands for. */
export type GrantItem =
  /** Every skill of the agent, also later ones. */
  | { kind: 'skills' }
  | { kind: 'skill'; id: string }
  /** Every tool of a server, also later ones. */
  | { kind: 'server'; server: string }
  | { kind: 'mcp'; tool: string; server: string }
  /** A tool that comes with neither: a built-in one or an action. */
  | { kind: 'other' };

const SKILL_PREFIX = `${AgentCapabilities.skills}:`;
const SERVER_PREFIX = `${Constants.mcp_all}${Constants.mcp_delimiter}`;
/** The whole item, id included: a tool may be named `skills:` and anything else. */
const SKILL_ITEM = new RegExp(`^${SKILL_PREFIX}([0-9a-f]{24})$`);

/** One skill, as a grant that names each of them lists it. */
export const skillItem = (id: string): string => `${SKILL_PREFIX}${id}`;

const TOOL_PREFIX = 'mcp:';
/** Never holds the delimiter, so a reader that does not know this form finds no tool in it. */
const encodePart = (part: string): string =>
  encodeURIComponent(part).replaceAll(Constants.mcp_delimiter.slice(0, -1), '%5Fmcp');

/**
 * One tool of a server as an item that holds the two apart, for a tool whose key can be read in
 * more than one way. `undefined` where the names are longer than an item can be.
 */
export function mcpToolItem(server: string, tool: string): string | undefined {
  try {
    const item = `${TOOL_PREFIX}${encodePart(server)}:${encodePart(tool)}`;
    return item.length > MAX_RUN_GRANT_ITEM_LENGTH ? undefined : item;
  } catch {
    // A name that is no valid text cannot be written this way.
    return undefined;
  }
}

function readToolItem(item: string): GrantItem | undefined {
  const [server, tool, ...rest] = item.slice(TOOL_PREFIX.length).split(':');
  if (!item.startsWith(TOOL_PREFIX) || !server || !tool || rest.length > 0) return undefined;
  try {
    const read = { server: decodeURIComponent(server), tool: decodeURIComponent(tool) };
    return mcpToolItem(read.server, read.tool) === item ? { kind: 'mcp', ...read } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Tells what an item stands for by its full form. A tool and a server may each have a name that
 * contains the delimiter, so a tool's server is the longest of `servers` its key ends with, by
 * either spelling. Where none fits, the part after the last delimiter is taken for it.
 */
export function createGrantItemReader(
  servers: readonly string[] = [],
): (item: string) => GrantItem {
  const known = new Set(servers);
  const aliases = buildServerNameAliases(servers);
  const spellings = [...known, ...aliases.keys()];
  const named = (spelling: string): string =>
    known.has(spelling) ? spelling : (aliases.get(spelling) ?? spelling);
  return (item) => {
    if (item === AgentCapabilities.skills) return { kind: 'skills' };
    const id = SKILL_ITEM.exec(item)?.[1];
    if (id) return { kind: 'skill', id };
    const single = readToolItem(item);
    if (single) return single;
    if (item.startsWith(SERVER_PREFIX) && item.length > SERVER_PREFIX.length)
      return { kind: 'server', server: named(item.slice(SERVER_PREFIX.length)) };
    const [tool, spelling] = splitMCPToolKey(item, spellings);
    if (!tool || !spelling) return { kind: 'other' };
    if (!known.has(spelling) && !aliases.has(spelling) && isActionTool(item))
      return { kind: 'other' };
    return { kind: 'mcp', tool, server: named(spelling) };
  };
}

/**
 * Whether the key of a single tool can be read in more than one way: the delimiter is in it more
 * than once, or it could also be an action's. Which server such a key means depends on the
 * servers there are when it is read, so a grant that names each tool holds the tool by
 * {@link mcpToolItem} instead.
 */
export function isUnclearGrantItem(item: string): boolean {
  if (item.startsWith(SERVER_PREFIX) && item.length > SERVER_PREFIX.length) return false;
  const first = item.indexOf(Constants.mcp_delimiter);
  if (first < 0) return false;
  return first !== item.lastIndexOf(Constants.mcp_delimiter) || isActionTool(item);
}

/** Tools that come with more than one item, by the order in which an offer is looked up. */
const SHARED: Readonly<Record<string, readonly string[]>> = {
  read_file: [Tools.execute_code, AgentCapabilities.skills],
};

/** The key an agent has a server's tool by. */
export const serverToolKey = (server: string, tool: string): string =>
  `${tool}${Constants.mcp_delimiter}${server}`;

/**
 * The tools an agent asks for, by the items of `offered`. All of an agent's skills become the
 * single ones on offer, and a tool that only comes with its whole server becomes that server's item.
 * `servers` have their own names, which the keys an agent calls may spell in another way. What is
 * not on offer stays as it was asked for.
 */
export function offeredItems(
  asked: readonly string[],
  offered: readonly string[],
  servers: readonly string[] = offered.flatMap((item) => splitMCPToolKey(item)[1] ?? []),
): string[] {
  const open = new Set(offered);
  const read = createGrantItemReader(servers);
  const spell = (item: string): string => {
    const named = read(item);
    if (!('server' in named)) return item;
    return serverToolKey(named.server, 'tool' in named ? named.tool : Constants.mcp_all);
  };
  const find = (item: string): string[] => {
    if (open.has(item)) return [item];
    if (item === AgentCapabilities.skills) return offered.filter((entry) => SKILL_ITEM.test(entry));
    const wanted = read(item);
    if (!('server' in wanted)) return [];
    const on = (key: string) => offered.filter((entry) => spell(entry) === key);
    const single = on(spell(item));
    return single.length > 0 ? single : on(serverToolKey(wanted.server, Constants.mcp_all));
  };
  const resolve = (tool: string): string[] =>
    (SHARED[tool] ?? [tool]).map(find).find((items) => items.length > 0) ?? [tool];
  return [...new Set(asked.flatMap(resolve))];
}

/** Whether a follow decision keeps the trigger's stored grant, with or without a revision. */
export function isKeepAccess(access: FollowAccess | undefined): access is 'keep' | KeepRunGrant {
  return access === 'keep' || (typeof access === 'object' && access != null && 'keep' in access);
}

/** The grant revision a keep decision was made against, or `undefined` when omitted. */
export function keepRevision(access: FollowAccess | undefined): string | undefined {
  return typeof access === 'object' && access != null && 'keep' in access ? access.keep : undefined;
}

/** The grant confirmation carried by a decision, or `undefined` for `none` or keep. */
export function grantChoice(access: FollowAccess | undefined): ConfirmRunGrant | undefined {
  return typeof access === 'object' && access != null && !('keep' in access) ? access : undefined;
}

/** Everything a choice allows, as one list: also the tools it holds by their declared server. */
export const chosenItems = ({ allow, tools = [] }: Pick<ConfirmRunGrant, 'allow' | 'tools'>) => [
  ...tools,
  ...Object.entries(allow).flatMap(([server, names]) =>
    names.map((tool) => serverToolKey(server, tool)),
  ),
];

/** Whether an item stands for others: every tool of a server, or all of an agent's skills. */
export function isGrantGroup({ kind }: GrantItem): boolean {
  return kind === 'skills' || kind === 'server';
}

/** Whether the agents have nothing an owner could allow, not even something that was not read. */
export function hasNothingToGrant({
  targets,
  tools,
}: Pick<RunGrantView, 'targets' | 'tools'>): boolean {
  return (
    targets.length === 0 &&
    tools.offered.length === 0 &&
    !tools.servers?.length &&
    !tools.unread?.length &&
    !tools.unclear?.length
  );
}

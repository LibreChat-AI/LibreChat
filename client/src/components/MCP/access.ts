import {
  Constants,
  isGrantGroup,
  offeredItems,
  serverToolKey,
  createGrantItemReader,
} from 'librechat-data-provider';
import type { ConfirmRunGrant, RunGrantView, ToolEffect } from 'librechat-data-provider';

type Known = Pick<RunGrantView['tools'], 'effects'>;

const HOUR_MS = 3_600_000;
/** A run may start late and takes its time, so access outlasts the last one of a schedule. */
const SPARE_HOURS = 24;
/** The agent's own tools that change nothing. Every other built-in tool may do anything. */
const READING = new Set(['web_search', 'file_search', 'ask_user_question']);

/** What a tool is said to do. Nothing said means it may change, send and delete. */
export const effectOf = (tool: string, { effects }: Known): ToolEffect | undefined =>
  effects?.[tool] ?? (READING.has(tool) ? 'reads' : undefined);

export const readingTools = (tools: readonly string[], known: Known): string[] =>
  tools.filter((tool) => effectOf(tool, known) === 'reads');

type Choice = Pick<ConfirmRunGrant, 'allow' | 'tools'>;

/** The tools on offer of each server its operator declared, as one list. */
const declaredTools = (
  targets: RunGrantView['targets'],
  isIn: (tool: string, server: string) => boolean = () => true,
): string[] =>
  targets.flatMap(({ resource: { serverName }, permittedTools }) => [
    ...new Set(
      permittedTools
        .flatMap((by) => by.tools)
        .filter((tool) => isIn(tool, serverName))
        .map((tool) => serverToolKey(serverName, tool)),
    ),
  ]);

/** Everything on offer as one list. */
export const offeredTools = ({ targets, tools }: RunGrantView): string[] => [
  ...tools.offered,
  ...declaredTools(targets),
];

/** The same list as a confirmation takes it: a declared server's tools under its name. */
export function splitTools({ targets }: RunGrantView, items: readonly string[]): Required<Choice> {
  const rest = new Set(items);
  const allow: Choice['allow'] = {};
  for (const { resource, permittedTools } of targets) {
    const offered = [...new Set(permittedTools.flatMap((by) => by.tools))];
    const chosen = offered.filter((tool) => rest.delete(serverToolKey(resource.serverName, tool)));
    // The whole server takes in each tool an agent names there, or that agent would go without.
    const names = chosen.includes(Constants.mcp_all) ? offered : chosen;
    if (names.length > 0) allow[resource.serverName] = names;
  }
  return { allow, tools: [...rest] };
}

/** Whether one of the items stands for a whole server or for all skills, so none can be counted. */
export const hasGroup = (items: readonly string[], { servers }: RunGrantView['tools']): boolean => {
  const read = createGrantItemReader(servers);
  return items.some((item) => isGrantGroup(read(item)));
};

/** The servers the agent uses that nobody can allow: the settings of the deployment rule them out. */
export function blockedServers({ targets, tools }: RunGrantView): string[] {
  const read = createGrantItemReader(tools.servers);
  const open = new Set(targets.map(({ resource }) => resource.serverName));
  for (const tool of [...tools.offered, ...(tools.unread ?? []), ...(tools.unclear ?? [])]) {
    const item = read(tool);
    if ('server' in item) open.add(item.server);
  }
  return (tools.servers ?? []).filter((server) => !open.has(server));
}

/** The tools a grant in force allows that are still on offer. */
function grantTools(view: RunGrantView, items: readonly string[]): string[] {
  const { state, everything, targets, tools, allowed } = view;
  if (state !== 'active') return [];
  if (everything) return offeredTools(view);
  const held = new Set(items);
  return [
    ...tools.offered.filter((tool) => held.has(tool)),
    ...declaredTools(targets, (tool, server) =>
      (allowed[server] ?? []).some((name) => name === tool || name === Constants.mcp_all),
    ),
  ];
}

export interface Asked {
  /** What every agent with the tool already has (for ticks and adding). */
  held: string[];
  /** Every tool the grant in force allows the follow to use. */
  allowed: string[];
  /** What it asks for besides, and could be given. */
  missing: string[];
  /** What it asks for and is not on offer. */
  absent: string[];
}

export function readAsked(view: RunGrantView | undefined, needs: readonly string[] = []): Asked {
  if (!view) return { held: [], allowed: [], missing: [], absent: [] };
  const offered = offeredTools(view);
  const asked = offeredItems(needs, offered, view.tools.servers);
  const held = grantTools(view, view.tools.kept ?? view.tools.allowed);
  const allowed = grantTools(view, view.tools.allowed);
  const has = new Set(held);
  const open = new Set(offered);
  return {
    held,
    allowed,
    missing: asked.filter((tool) => open.has(tool) && !has.has(tool)),
    absent: asked.filter((tool) => !open.has(tool)),
  };
}

export const hoursUntil = (time: string): number =>
  Math.ceil((Date.parse(time) - Date.now()) / HOUR_MS);

/** How long the access of a schedule is wanted: to its last run, or for good where it has none. */
export const scheduleHours = (end?: string): number =>
  end == null ? Infinity : Math.max(0, hoursUntil(end)) + SPARE_HOURS;

/**
 * How long new access lasts: as long as it is wanted and the server allows, and never shorter
 * than the access it replaces.
 */
export function accessHours(view: RunGrantView, wanted: number): number {
  const left =
    view.state === 'active' && view.expiresAtMs != null
      ? Math.ceil((view.expiresAtMs - Date.now()) / HOUR_MS)
      : 0;
  return Math.min(Math.max(1, wanted, left), view.offer?.maxLifetimeHours ?? Infinity);
}

/** Whether the access of a schedule ends before its last run, with no sign-in to renew it. */
export const endsEarly = (view: RunGrantView, wanted: number): boolean =>
  view.offer?.renewsFromHours == null && accessHours(view, wanted) < wanted - SPARE_HOURS;

export const accessEnd = (view: RunGrantView, wanted: number): number =>
  Date.now() + accessHours(view, wanted) * HOUR_MS;

/** An end as the chat says it: to the minute. */
export const accessTime = (at: number): string =>
  new Date(at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

/** A confirmation of exactly these tools, or nothing where none can be given. */
export function accessRequest(
  view: RunGrantView,
  tools: string[],
  wanted: number,
): ConfirmRunGrant | undefined {
  if (!view.offer || tools.length === 0) return undefined;
  const { digest, workspaceDigest } = view.offer;
  return {
    offerDigest: digest,
    ...(workspaceDigest && { workspaceDigest }),
    expectedRevision: view.revision,
    lifetimeHours: accessHours(view, wanted),
    ...splitTools(view, tools),
  };
}

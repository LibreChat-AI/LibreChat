import * as agentsSdk from '@librechat/agents';
import { logger } from '@librechat/data-schemas';
import {
  Constants,
  TOOL_DISPATCHER_NAME,
  actionDelimiter,
  isActionTool,
  normalizeServerName,
} from 'librechat-data-provider';
import type { LCTool, LCToolRegistry } from '@librechat/agents';
import type { IContextEntry } from '@librechat/data-schemas';
import type { AdminToolFilterConfig } from '~/tools/filter';
import { builtinCapability, builtinRank, isUndispatchable, schemaProfile } from './builtins';
import { getToolDefinition } from '~/tools/registry/definitions';
import { formatMCPServerInstructions } from '~/mcp/utils';
import { toolkitParent } from '~/tools/toolkits/mapping';
import { isAdminToolAllowed } from '~/tools/filter';
import { sortNames } from '~/agents/promptCache';

/** Host policy passed to `@librechat/agents` `AgentInputs.toolDispatch` and `createToolSearch`. */
export type ToolDispatchOptions = {
  canDispatch?: (toolName: string) => boolean;
};

/** Tool definition carrying the optional SDK `disabled` marker (`@librechat/agents` PR #851). */
export type PlanToolDefinition = LCTool & {
  disabled?: { reason?: string };
};

/** Whether the installed `@librechat/agents` exports the `call_tool` dispatcher. */
export function hasSdkToolDispatcher(): boolean {
  return typeof (agentsSdk as { TOOL_DISPATCHER_NAME?: unknown }).TOOL_DISPATCHER_NAME === 'string';
}

/**
 * Ledger key prefix of a tool group: `tool:builtin:<capability>`, `tool:mcp:<server>`,
 * `tool:action:<domain>`, `tool:agent:<tool>`; and `tool:search:<server>`, whose value is that
 * server's line in the list of deferred tools.
 */
export const TOOL_GROUP_PREFIX = 'tool:';

const GroupKinds = {
  builtin: 'builtin',
  mcp: 'mcp',
  action: 'action',
  agent: 'agent',
  search: 'search',
} as const;

export const isToolGroupKey = (key: string): boolean => key.startsWith(TOOL_GROUP_PREFIX);

const groupKey = (kind: string, name: string) => `${TOOL_GROUP_PREFIX}${kind}:${name}`;
const isBuiltinKey = (key: string) => key.startsWith(groupKey(GroupKinds.builtin, ''));
const ACTION_PREFIX = groupKey(GroupKinds.action, '');
const isMcpKey = (key: string): boolean => key.startsWith(groupKey(GroupKinds.mcp, ''));
const LIST_PREFIX = groupKey(GroupKinds.search, '');
const isListKey = (key: string) => key.startsWith(LIST_PREFIX);
/** The line of deferred tools that come from no server. */
const OTHER_TOOLS = `${LIST_PREFIX}other`;
/** The group of the server that a list line is about; any other key as it is. */
const toServerKey = (key: string) =>
  isListKey(key) && key !== OTHER_TOOLS
    ? groupKey(GroupKinds.mcp, key.slice(LIST_PREFIX.length))
    : key;
/** Whether a group tells of an MCP server. */
export const isServerKey = (key: string): boolean => isMcpKey(toServerKey(key));
const isAgentToolKey = (key: string) => key.startsWith(groupKey(GroupKinds.agent, ''));
const builtinName = (key: string) => key.slice(groupKey(GroupKinds.builtin, '').length);

/** The schema part of a tool definition that reaches the provider. */
interface ToolSchema {
  name: string;
  description?: string;
  parameters?: LCTool['parameters'];
}

/** Stored value of a tool group: what the model is told about it. */
interface ToolGroupValue {
  /** Raw MCP server name as stored in the registry, retained to avoid normalization collisions. */
  serverName?: string;
  /** Sorted raw MCP server names when multiple loaded servers share a normalized key. */
  serverNames?: string[];
  instructions?: string;
  tools: ToolSchema[];
}

export interface LiveToolGroup {
  value: string;
  definitions: PlanToolDefinition[];
}

/** The tool groups an agent has this turn, sampled when the user sends the message. */
export interface LiveToolGroups {
  /** Groups with at least one bindable tool, in their initial order. */
  groups: Map<string, LiveToolGroup>;
  /** Raw registry names of loaded bindable MCP servers. */
  rawServers?: ReadonlySet<string>;
  /** Raw registry names owning each loaded bindable MCP group key. */
  rawServersByKey?: ReadonlyMap<string, ReadonlySet<string>>;
  /** Groups the agent selected whose tools failed to load (server unreachable, sign-in pending). */
  unavailable: Set<string>;
  /** Groups of the MCP servers hidden from the acting user: never bound, never instructed. */
  hidden: Set<string>;
  /** Raw registry names of MCP servers hidden from the acting user. */
  hiddenRaw?: ReadonlySet<string>;
  /**
   * Groups of the MCP servers currently accessible to the acting user, when known. An anchored
   * MCP group absent from both `groups` and `accessible` was removed or revoked and must leave
   * the prompt and re-anchor the segment.
   */
  accessible?: ReadonlySet<string>;
  /** Raw registry names of MCP servers currently accessible to the acting user, when known. */
  accessibleRaw?: ReadonlySet<string>;
  /**
   * Loaded grouped tool names that are not directly bindable (`defer_loading: true` or
   * `allowed_callers` excluding `'direct'`). Used to re-anchor cleanly when an anchored tool's
   * loading or caller policy changes.
   */
  nonBindableTools?: Set<string>;
  /** Active admin tool filter (`filteredTools` / `includedTools`) for dropping hidden agent tools. */
  adminToolFilter?: AdminToolFilterConfig;
}

/** The fields of an initialized agent the tool plan reads and writes. */
export interface ToolPlanAgent {
  toolDefinitions?: PlanToolDefinition[];
  toolRegistry?: LCToolRegistry;
  /** Tool names the agent asked for before loading (`agent.tools`). */
  selectedToolNames?: readonly string[];
  /** Accessible MCP server names resolved during initialization, when available. */
  accessibleMcpServerNames?: readonly string[];
  /** Binds the SDK's dispatcher tool for this run. */
  toolDispatch?: boolean;
  /** The live tools and instruction surface before a plan; isolated subagent copies run with these. */
  liveTools?: {
    toolDefinitions?: PlanToolDefinition[];
    toolRegistry?: LCToolRegistry;
    toolContextMap?: Record<string, unknown>;
    instructions?: string | null;
    mcpInstructions?: string;
  };
  /** Base instructions before anchored MCP instructions are appended. */
  instructions?: string | null;
  /** Built-in tool instructions, by tool name. */
  toolContextMap?: Record<string, unknown>;
  /** The skills capability owns the file tools only without a code environment. */
  codeEnvAvailable?: boolean;
}

const loadedDefinitions = (agent: ToolPlanAgent): PlanToolDefinition[] =>
  agent.liveTools?.toolDefinitions ?? agent.toolDefinitions ?? [];

function mcpServerOf(definition: LCTool): string | undefined {
  if (definition.serverName) {
    return normalizeServerName(definition.serverName);
  }
  const index = definition.name.lastIndexOf(Constants.mcp_delimiter);
  return index > 0 ? definition.name.slice(index + Constants.mcp_delimiter.length) : undefined;
}

/** The tools a search can find, one line for each server; empty when names break the listing. */
export function listDeferredTools(registry: LCToolRegistry | undefined): string {
  try {
    return agentsSdk.getDeferredToolsListing(registry, true);
  } catch {
    logger.warn('[tools] Could not list deferred tools, keeping the search instructions');
    return '';
  }
}

/** The list as the model reads it, behind the description of `tool_search` or in an update. */
export const describeDeferredTools = (listing: string): string =>
  `Deferred tools (search to load, … = has parameters):\n${listing}`;

/** The group a tool belongs to; undefined for a tool no group owns, which stays live. */
export function getToolGroupKey(
  definition: LCTool,
  codeEnvAvailable?: boolean,
): string | undefined {
  const { name } = definition;
  if (isActionTool(name)) {
    return groupKey(
      GroupKinds.action,
      name.slice(name.indexOf(actionDelimiter) + actionDelimiter.length),
    );
  }
  const server =
    definition.serverName != null || name.includes(Constants.mcp_delimiter)
      ? mcpServerOf(definition)
      : undefined;
  if (server != null) {
    return groupKey(GroupKinds.mcp, server);
  }
  const capability = builtinCapability(name, codeEnvAvailable);
  if (capability != null) {
    return groupKey(GroupKinds.builtin, capability);
  }
  if (getToolDefinition(name) != null) {
    return groupKey(GroupKinds.agent, toolkitParent[name] ?? name);
  }
  return undefined;
}

/** Group keys named by the agent's selected tools, loaded or not. */
function selectedGroupKeys(names: readonly string[], codeEnvAvailable?: boolean): Set<string> {
  const keys = new Set<string>();
  for (const name of names) {
    /** Marks a server as added, and names none of its tools. */
    if (name.startsWith(`${Constants.mcp_server}${Constants.mcp_delimiter}`)) {
      continue;
    }
    const mcpIndex = name.lastIndexOf(Constants.mcp_delimiter);
    if (isActionTool(name)) {
      keys.add(getToolGroupKey({ name }) as string);
    } else if (mcpIndex > 0) {
      keys.add(groupKey(GroupKinds.mcp, name.slice(mcpIndex + Constants.mcp_delimiter.length)));
    } else {
      const key = getToolGroupKey({ name }, codeEnvAvailable);
      if (key != null) {
        keys.add(key);
      }
    }
  }
  return keys;
}

const isBindable = (definition: LCTool) =>
  definition.defer_loading !== true &&
  (definition.allowed_callers == null || definition.allowed_callers.includes('direct'));

const toSchema = ({ name, description, parameters }: LCTool): ToolSchema => ({
  name,
  ...(description != null && { description }),
  ...(parameters != null && { parameters }),
});

function byName(a: { name: string }, b: { name: string }): number {
  if (a.name === b.name) {
    return 0;
  }
  return a.name < b.name ? -1 : 1;
}

/** Instructions of a built-in group's tools, by tool name. */
function builtinInstructions(agent: ToolPlanAgent, definitions: LCTool[]): string | undefined {
  const texts = definitions
    .map(({ name }) => agent.toolContextMap?.[name])
    .filter((text): text is string => typeof text === 'string' && text !== '');
  return texts.length > 0 ? texts.join('\n') : undefined;
}

function toMcpGroupKeys(names: Iterable<string>): Set<string> {
  return new Set([...names].map((name) => groupKey(GroupKinds.mcp, normalizeServerName(name))));
}

function anchoredServerNames(group: ToolGroupValue | undefined): readonly string[] | undefined {
  if (Array.isArray(group?.serverNames) && group.serverNames.length > 0) {
    return group.serverNames;
  }
  return group?.serverName != null ? [group.serverName] : undefined;
}

function normalizeRawServerNames(
  rawServerNames: string | readonly string[] | undefined,
): readonly string[] | undefined {
  if (rawServerNames == null) {
    return undefined;
  }
  return typeof rawServerNames === 'string' ? [rawServerNames] : rawServerNames;
}

/**
 * Whether an anchored MCP group is hidden from, removed from, or no longer accessible to the
 * acting user. Compares raw registry names when preserved in the anchor so servers with colliding
 * normalized names (such as `Sales Force` and `Sales_Force`) stay distinct. A loaded group with
 * the matching identity keeps its schemas and instructions (for example, a user-sourced server
 * sharing the name of a hidden YAML server).
 */
export function isInaccessibleMCPGroup(
  key: string,
  toolGroups: LiveToolGroups | undefined,
  rawServerNames?: string | readonly string[],
): boolean {
  if (toolGroups != null && isListKey(key)) {
    const server = toServerKey(key);
    const { groups, unavailable } = toolGroups;
    /** Away for now only while the agent selects tools of a server that is not loaded. */
    const isAway = unavailable.has(server) && !groups.has(server);
    return !groups.has(key) && (!isAway || isInaccessibleMCPGroup(server, toolGroups));
  }
  if (toolGroups == null || !isMcpKey(key)) {
    /** An action needs no connection: one that is not loaded was removed or is not allowed. */
    return toolGroups?.groups.has(key) === false && key.startsWith(ACTION_PREFIX);
  }
  const names = normalizeRawServerNames(rawServerNames);
  if (names != null && names.length > 0 && toolGroups.rawServers != null) {
    return names.some((name) => {
      if (toolGroups.rawServers!.has(name)) {
        return false;
      }
      if (toolGroups.hiddenRaw?.has(name) === true) {
        return true;
      }
      return toolGroups.accessibleRaw != null && !toolGroups.accessibleRaw.has(name);
    });
  }
  if (toolGroups.groups.has(key)) {
    return false;
  }
  if (toolGroups.hidden.has(key)) {
    return true;
  }
  return toolGroups.accessible != null && !toolGroups.accessible.has(key);
}

function isAdminHiddenToolGroup(key: string, filter?: AdminToolFilterConfig | null): boolean {
  if (filter == null) return false;
  if (isBuiltinKey(key)) return !isAdminToolAllowed(builtinName(key), filter);
  return (
    isAgentToolKey(key) &&
    !isAdminToolAllowed(key.slice(groupKey(GroupKinds.agent, '').length), filter)
  );
}

/**
 * Whether a normalized MCP group key's live raw server owner set differs from the anchored owner
 * set (for example, `Sales Force` replaced by or joined by `Sales_Force`). Converges once
 * re-anchored with the complete live owner set.
 */
function hasMCPKeyOwnerChanged(
  key: string,
  toolGroups: LiveToolGroups | undefined,
  rawServerNames?: string | readonly string[],
): boolean {
  const names = normalizeRawServerNames(rawServerNames);
  if (toolGroups == null || !isMcpKey(key) || names == null || names.length === 0) {
    return false;
  }
  const liveOwners = toolGroups.rawServersByKey?.get(key);
  if (liveOwners == null || liveOwners.size === 0) {
    return false;
  }
  return liveOwners.size !== names.length || names.some((name) => !liveOwners.has(name));
}

/**
 * Whether an anchor contains an MCP group whose server is absent from the live loaded groups
 * and not already classified as hidden, so a caller may lazily hydrate the full accessible set.
 */
export function hasMissingAnchoredMCPGroup(
  anchor: readonly IContextEntry[],
  toolGroups: LiveToolGroups,
): boolean {
  for (const { key, value } of anchor) {
    /** As loaded now: its servers are there, without reading the value. */
    const server = toServerKey(key);
    if (!isMcpKey(server) || toolGroups.groups.get(key)?.value === value) {
      continue;
    }
    const names = anchoredServerNames(readGroupValue(value));
    if (names != null && names.length > 0 && toolGroups.rawServers != null) {
      if (
        names.some(
          (name) => !toolGroups.rawServers!.has(name) && toolGroups.hiddenRaw?.has(name) !== true,
        )
      ) {
        return true;
      }
      continue;
    }
    const { groups, hidden } = toolGroups;
    if (!groups.has(key) && !groups.has(server) && !hidden.has(server)) {
      return true;
    }
  }
  return false;
}

/** Tools of servers and actions come and go one by one; the others are LibreChat's own. */
const isRemovable = (key: string) => isMcpKey(key) || key.startsWith(ACTION_PREFIX);

/** Names of the tools in a stored group that a person can lose or remove. */
export function listRemovableTools(key: string, value: string): string[] {
  if (isListKey(key)) {
    const names = value.slice(value.indexOf(': ') + 2).split(', ');
    return names.map((name) => name.replace('(…)', ''));
  }
  return (isRemovable(key) && readGroupValue(value)?.tools.map(({ name }) => name)) || [];
}

/** Keys of the groups in `told` whose server or action the acting user may not use. */
export function findHiddenGroups(
  told: readonly IContextEntry[],
  toolGroups: LiveToolGroups,
): string[] {
  const isHidden = ({ key, value }: IContextEntry) =>
    value != null &&
    toolGroups.groups.get(key)?.value !== value &&
    isInaccessibleMCPGroup(key, toolGroups, anchoredServerNames(readGroupValue(value)));
  return told.filter(isHidden).map(({ key }) => key);
}

/**
 * Samples the agent's tool groups. The initial order is the order a new anchor
 * binds them in: built-in capabilities in a fixed order, MCP servers by name,
 * then the other groups in the order the agent lists them; tools inside a group
 * by name.
 *
 * @param getInstructions - raw MCP server name to its instructions
 * @param getHidden - raw names of the MCP servers hidden from the acting user
 * @param getAccessible - raw names of all MCP servers accessible to the acting user
 */
export async function collectToolGroups({
  agent,
  getInstructions,
  getHidden,
  getAccessible,
  adminToolFilter,
}: {
  agent: ToolPlanAgent;
  getInstructions?: (servers: string[]) => Promise<Record<string, string>>;
  getHidden?: () => Promise<Iterable<string>>;
  getAccessible?: () => Promise<Iterable<string> | undefined>;
  adminToolFilter?: AdminToolFilterConfig | null;
}): Promise<LiveToolGroups> {
  const members = new Map<string, PlanToolDefinition[]>();
  const rawServersByKey = new Map<string, Set<string>>();
  const nonBindableTools = new Set<string>();
  for (const definition of loadedDefinitions(agent)) {
    const key = getToolGroupKey(definition, agent.codeEnvAvailable);
    if (key == null) {
      continue;
    }
    if (!isBindable(definition)) {
      nonBindableTools.add(definition.name);
      continue;
    }
    let groupMembers = members.get(key);
    if (groupMembers == null) {
      groupMembers = [];
      members.set(key, groupMembers);
    }
    groupMembers.push(definition);
    if (isMcpKey(key)) {
      const serverName = definition.serverName ?? key.slice(groupKey(GroupKinds.mcp, '').length);
      let keyOwners = rawServersByKey.get(key);
      if (keyOwners == null) {
        keyOwners = new Set<string>();
        rawServersByKey.set(key, keyOwners);
      }
      keyOwners.add(serverName);
    }
  }
  const rawServerSet = new Set<string>();
  for (const owners of rawServersByKey.values()) {
    for (const name of owners) {
      rawServerSet.add(name);
    }
  }
  const [instructions, hiddenRawIter, accessibleRawIter] = await Promise.all([
    rawServerSet.size > 0 && getInstructions != null
      ? getInstructions(sortNames(rawServerSet))
      : Promise.resolve({} as Record<string, string>),
    getHidden != null ? getHidden() : Promise.resolve([] as Iterable<string>),
    getAccessible != null ? getAccessible() : Promise.resolve(undefined),
  ]);

  const builtinKeys = [...members.keys()]
    .filter(isBuiltinKey)
    .sort((a, b) => builtinRank(builtinName(a)) - builtinRank(builtinName(b)));
  const mcpKeys = sortNames([...members.keys()].filter((key) => rawServersByKey.has(key)));
  const otherKeys = [...members.keys()].filter(
    (key) => !rawServersByKey.has(key) && !isBuiltinKey(key),
  );
  const groups = new Map<string, LiveToolGroup>();
  for (const key of [...builtinKeys, ...mcpKeys, ...otherKeys]) {
    const definitions = members.get(key) as PlanToolDefinition[];
    const owners = rawServersByKey.get(key);
    const sortedOwners = owners != null ? sortNames(owners) : undefined;
    let groupInstructions: string | undefined;
    if (sortedOwners != null) {
      groupInstructions =
        sortedOwners
          .map((server) => instructions[server])
          .filter(Boolean)
          .join('\n\n') || undefined;
    } else if (isBuiltinKey(key)) {
      groupInstructions = builtinInstructions(agent, definitions);
    }
    const value: ToolGroupValue = {
      ...(sortedOwners != null && sortedOwners.length === 1 && { serverName: sortedOwners[0] }),
      ...(sortedOwners != null && sortedOwners.length > 1 && { serverNames: sortedOwners }),
      ...(groupInstructions && { instructions: groupInstructions }),
      tools: definitions.map(toSchema).sort(byName),
    };
    groups.set(key, { value: JSON.stringify(value), definitions });
  }
  const listing = listDeferredTools(agent.liveTools?.toolRegistry ?? agent.toolRegistry);
  for (const line of listing ? listing.split('\n') : []) {
    const key = `${LIST_PREFIX}${line.slice(0, line.indexOf(': '))}`;
    groups.set(key, { value: line, definitions: [] });
  }
  const unavailable = new Set(
    [...selectedGroupKeys(agent.selectedToolNames ?? [], agent.codeEnvAvailable)].filter(
      (key) => !groups.has(key) && !isAdminHiddenToolGroup(key, adminToolFilter),
    ),
  );
  const hiddenRaw = new Set(hiddenRawIter);
  const accessibleRaw = accessibleRawIter != null ? new Set(accessibleRawIter) : undefined;
  /** Raw names, as the registry keeps them, in the form the group keys use. */
  const hidden = toMcpGroupKeys(hiddenRaw);
  const accessible = accessibleRaw != null ? toMcpGroupKeys(accessibleRaw) : undefined;
  return {
    groups,
    rawServers: rawServerSet,
    rawServersByKey,
    unavailable,
    hidden,
    hiddenRaw,
    ...(accessible != null && { accessible, accessibleRaw }),
    ...(nonBindableTools.size > 0 && { nonBindableTools }),
    ...(adminToolFilter != null && { adminToolFilter }),
  };
}

function readGroupValue(value: string | null | undefined): ToolGroupValue | undefined {
  if (value == null) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(value) as ToolGroupValue;
    return Array.isArray(parsed?.tools) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function describeGroup(key: string): string {
  const [kind, ...rest] = key.slice(TOOL_GROUP_PREFIX.length).split(':');
  const name = rest.join(':');
  if (kind === GroupKinds.mcp) {
    return `MCP server \`${name}\``;
  }
  if (kind === GroupKinds.builtin) {
    return `built-in capability \`${name}\``;
  }
  return kind === GroupKinds.action ? `action \`${name}\`` : `tool \`${name}\``;
}

function describeSchema(tool: ToolSchema): string[] {
  return [
    `- ${tool.name}: ${tool.description ?? ''}`.trimEnd(),
    `  parameters: ${JSON.stringify(tool.parameters ?? { type: 'object' })}`,
  ];
}

const sameSchema = (a: ToolSchema, b: ToolSchema) =>
  a.description === b.description && JSON.stringify(a.parameters) === JSON.stringify(b.parameters);

/** All tool names bound across every anchored tool group in a segment anchor. */
export function collectAnchoredToolNames(anchor: readonly IContextEntry[]): Set<string> {
  const names = new Set<string>();
  for (const { key, value } of anchor) {
    if (!isToolGroupKey(key)) {
      continue;
    }
    const group = readGroupValue(value);
    if (group == null) {
      continue;
    }
    for (const tool of group.tools) {
      names.add(tool.name);
    }
  }
  return names;
}

function resolveAnchoredNames(
  anchored: boolean | string | ReadonlySet<string> | null,
): ReadonlySet<string> | undefined {
  if (anchored instanceof Set) {
    return anchored;
  }
  if (typeof anchored === 'string') {
    const anchoredGroup = readGroupValue(anchored);
    if (anchoredGroup != null) {
      return new Set(anchoredGroup.tools.map((tool) => tool.name));
    }
  }
  return undefined;
}

/**
 * Announces what changed in a group the model already knows. The `tools` parameter keeps
 * the schemas of the anchor, so a changed schema is stated here, in the message: calls follow
 * these parameters, and tools that are new reach the model through the dispatcher.
 */
function renderGroupChange(
  label: string,
  previous: ToolGroupValue,
  current: ToolGroupValue,
  anchored: boolean | string | ReadonlySet<string> | null = true,
) {
  const before = new Map(previous.tools.map((tool) => [tool.name, tool]));
  const now = new Map(current.tools.map((tool) => [tool.name, tool]));
  const anchoredNames = resolveAnchoredNames(anchored);
  const isToolDirect = (name: string) =>
    anchoredNames != null ? anchoredNames.has(name) : anchored !== false;

  const added = current.tools.filter((tool) => !before.has(tool.name));
  const restoredDirect =
    anchoredNames != null ? added.filter((tool) => anchoredNames.has(tool.name)) : [];
  const addedDeferred =
    anchoredNames != null ? added.filter((tool) => !anchoredNames.has(tool.name)) : added;

  const changed = current.tools.filter(
    (tool) => before.has(tool.name) && !sameSchema(before.get(tool.name) as ToolSchema, tool),
  );
  const changedDirect = changed.filter((tool) => isToolDirect(tool.name));
  const changedDeferred = changed.filter((tool) => !isToolDirect(tool.name));

  const removed = previous.tools.filter((tool) => !now.has(tool.name));
  const lines = [`Tools of ${label} changed.`];
  if (restoredDirect.length > 0) {
    lines.push(
      'Restored tools. They are available again; call them directly, following these parameters.',
    );
    restoredDirect.forEach((tool) => lines.push(...describeSchema(tool)));
  }
  if (addedDeferred.length > 0) {
    lines.push(
      `New tools. They are not in your tool list: call them with \`${TOOL_DISPATCHER_NAME}\`, giving "name" and "arguments" (a JSON object string following "parameters").`,
    );
    addedDeferred.forEach((tool) => lines.push(...describeSchema(tool)));
  }
  if (changedDirect.length > 0) {
    lines.push(
      'Changed tools. Your tool list still shows their previous parameters: call them directly, following these.',
    );
    changedDirect.forEach((tool) => lines.push(...describeSchema(tool)));
  }
  if (changedDeferred.length > 0) {
    lines.push(
      `Changed tools. They are not in your tool list: call them with \`${TOOL_DISPATCHER_NAME}\`, giving "name" and "arguments" (a JSON object string following "parameters").`,
    );
    changedDeferred.forEach((tool) => lines.push(...describeSchema(tool)));
  }
  if (removed.length > 0) {
    lines.push(
      `Removed tools, calls to them will fail: ${removed.map(({ name }) => name).join(', ')}.`,
    );
  }
  if (previous.instructions !== current.instructions) {
    lines.push(
      current.instructions
        ? `Updated instructions:\n${current.instructions}`
        : 'The server no longer has instructions.',
    );
  }
  return lines.join('\n');
}

/**
 * Announces a group made available mid-segment with everything the model needs
 * to call it through the dispatcher, since its schemas are not in `tools`; or what changed
 * in a group it already knows.
 */
export function renderToolGroupUpdate(
  key: string,
  value: string | null,
  previous: string | null,
  _agent: ToolPlanAgent,
  wasKnown = false,
  lastSeen: string | null = null,
  anchored: boolean | string | ReadonlySet<string> | null = true,
): string {
  if (isListKey(key)) {
    const server = key.slice(LIST_PREFIX.length);
    if (value == null) {
      return `Deferred tools of \`${server}\` are not available for now.`;
    }
    const changed = wasKnown ? `Deferred tools of \`${server}\` changed.\n` : '';
    return `${changed}${describeDeferredTools(value)}`;
  }
  const label = describeGroup(key);
  if (value == null) {
    return `Tools of ${label} were switched off; calls to them will fail.`;
  }
  const group = readGroupValue(value);
  const earlier = readGroupValue(previous);
  if (group != null && earlier != null) {
    return renderGroupChange(label, earlier, group, anchored);
  }
  if (wasKnown) {
    /** Back after being switched off: state what changed while it was off, if anything. */
    const before = readGroupValue(lastSeen);
    if (group != null && before != null && lastSeen !== value) {
      return `Tools of ${label} are available again.\n${renderGroupChange(label, before, group, anchored)}`;
    }
    return `Tools of ${label} are available again.`;
  }
  const anchoredNames = resolveAnchoredNames(anchored);
  const tools = group?.tools ?? [];
  const directTools =
    anchoredNames != null ? tools.filter((tool) => anchoredNames.has(tool.name)) : [];
  const deferredTools =
    anchoredNames != null ? tools.filter((tool) => !anchoredNames.has(tool.name)) : tools;

  if (directTools.length === 0) {
    const lines = [
      `Tools of ${label} are now available. They are not in your tool list: call them with \`${TOOL_DISPATCHER_NAME}\`, giving "name" and "arguments" (a JSON object string following "parameters").`,
    ];
    if (group?.instructions) {
      lines.push(group.instructions);
    }
    deferredTools.forEach((tool) => lines.push(...describeSchema(tool)));
    return lines.join('\n');
  }

  const lines = [`Tools of ${label} are now available.`];
  if (group?.instructions) {
    lines.push(group.instructions);
  }
  lines.push('Already in your tool list: call them directly, following these parameters.');
  directTools.forEach((tool) => lines.push(...describeSchema(tool)));
  if (deferredTools.length > 0) {
    lines.push(
      `New tools. They are not in your tool list: call them with \`${TOOL_DISPATCHER_NAME}\`, giving "name" and "arguments" (a JSON object string following "parameters").`,
    );
    deferredTools.forEach((tool) => lines.push(...describeSchema(tool)));
  }
  return lines.join('\n');
}

const byToolName = (groups: ReadonlyMap<string, LiveToolGroup>) =>
  new Map(
    [...groups.values()].flatMap(({ definitions }) =>
      definitions.map((definition): [string, PlanToolDefinition] => [definition.name, definition]),
    ),
  );

/** The list that a start tells of, without what is gone since: a paused run keeps its start. */
function readStartList(anchor: readonly IContextEntry[], toolGroups?: LiveToolGroups): string {
  const gone = new Set(toolGroups != null ? findHiddenGroups(anchor, toolGroups) : []);
  const lines = anchor.flatMap(({ key, value }) => {
    if (!isListKey(key) || value == null || gone.has(key)) {
      return [];
    }
    const now = toolGroups?.groups.get(key)?.value ?? value;
    const left = new Set(listRemovableTools(key, now));
    return listRemovableTools(key, value).every((name) => left.has(name)) ? value : now;
  });
  return lines.join('\n');
}

/** What a turn binds, derived from the segment anchor and the live tool groups. */
export interface ToolPlan {
  toolDefinitions: PlanToolDefinition[];
  /** Registry entries that change: deferred, disabled, or known only from the anchor. */
  registryEntries: PlanToolDefinition[];
  dispatch: boolean;
  /** Instructions of the anchored MCP servers, for the stable system prompt. */
  mcpInstructions: string;
  /** Instructions of all currently live bindable MCP servers, for isolated self-spawned children. */
  liveMcpInstructions: string;
  /** Normalized MCP server names owned by the tool plan (anchored or live bindable groups). */
  mcpServers: ReadonlySet<string>;
  /** Instructions of the anchored built-in capabilities, by capability. */
  toolContext: Record<string, string>;
  /** Built-in toolContextMap keys owned by the plan (anchored or live bindable built-ins). */
  ownedToolContextKeys: ReadonlySet<string>;
}

/**
 * Plans the tools of one turn. Anchored groups are bound from their stored
 * schemas in anchor order, after the tools that are not grouped; an anchored
 * group that is off now stays bound with `disabled`, unless its server is hidden
 * or removed/revoked from the user: that one is left out, schemas and instructions.
 * Live groups the anchor does not bind are deferred. Anchored MCP and built-in
 * instructions are returned for the system prompt.
 */
export function planTools({
  agent,
  anchor,
  toolGroups,
  dispatch,
}: {
  agent: ToolPlanAgent;
  anchor: readonly IContextEntry[];
  toolGroups?: LiveToolGroups;
  dispatch: boolean;
}): ToolPlan {
  const live = toolGroups?.groups ?? new Map<string, LiveToolGroup>();
  const registry = agent.liveTools?.toolRegistry ?? agent.toolRegistry;
  /** By name across groups: a file tool moves between the code and skills groups with the code environment. */
  const liveByName = byToolName(live);
  const loadedByName = new Map(
    loadedDefinitions(agent).map((definition): [string, PlanToolDefinition] => [
      definition.name,
      definition,
    ]),
  );
  const list = readStartList(anchor, toolGroups);
  const bound: PlanToolDefinition[] = [];
  const registryEntries: PlanToolDefinition[] = [];
  const instructions: Record<string, string> = {};
  const liveInstructions: Record<string, string> = {};
  const plannedMcpServers = new Set<string>();
  const toolContext: Record<string, string> = {};
  const ownedToolContextKeys = new Set<string>();
  const mcpPrefix = groupKey(GroupKinds.mcp, '');
  for (const [key, liveGroup] of live.entries()) {
    if (isMcpKey(key)) {
      const serverKey = key.slice(mcpPrefix.length);
      plannedMcpServers.add(serverKey);
      const liveValue = readGroupValue(liveGroup.value);
      if (liveValue?.instructions) {
        liveInstructions[serverKey] = liveValue.instructions;
      }
    } else if (isBuiltinKey(key)) {
      ownedToolContextKeys.add(builtinName(key));
      for (const tool of liveGroup.definitions) {
        ownedToolContextKeys.add(tool.name);
      }
    }
  }
  for (const { key, value } of anchor) {
    const group = isToolGroupKey(key) ? readGroupValue(value) : undefined;
    const owners = anchoredServerNames(group);
    if (
      group == null ||
      isInaccessibleMCPGroup(key, toolGroups, owners) ||
      isAdminHiddenToolGroup(key, toolGroups?.adminToolFilter) ||
      hasMCPKeyOwnerChanged(key, toolGroups, owners)
    ) {
      continue;
    }
    if (isMcpKey(key)) {
      const serverKey = key.slice(mcpPrefix.length);
      plannedMcpServers.add(serverKey);
      if (group.instructions) {
        instructions[serverKey] = group.instructions;
      }
    } else if (isBuiltinKey(key)) {
      ownedToolContextKeys.add(builtinName(key));
      for (const tool of group.tools) {
        ownedToolContextKeys.add(tool.name);
      }
      if (group.instructions) {
        toolContext[builtinName(key)] = group.instructions;
      }
    }
    const liveGroup = live.get(key);
    const reason =
      liveGroup == null && toolGroups?.unavailable.has(key) !== true
        ? 'switched off'
        : 'unavailable';
    const removable = liveGroup != null && isRemovable(key);
    for (const tool of group.tools) {
      const liveTool = liveByName.get(tool.name);
      if (removable && !loadedByName.has(tool.name)) {
        continue;
      }
      const loadedNonBindable = liveTool == null ? loadedByName.get(tool.name) : undefined;
      const allowsDirect =
        loadedNonBindable != null &&
        (loadedNonBindable.allowed_callers == null ||
          loadedNonBindable.allowed_callers.includes('direct'));
      if (loadedNonBindable != null && loadedNonBindable.defer_loading === true && allowsDirect) {
        bound.push({
          ...loadedNonBindable,
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
          defer_loading: false,
        });
        registryEntries.push({
          ...(registry?.get(tool.name) ?? loadedNonBindable),
          defer_loading: false,
        });
        continue;
      }
      if (loadedNonBindable != null && !allowsDirect) {
        /** Programmatic-only tool: disable only the direct binding, keeping its registry entry active. */
        bound.push({
          ...loadedNonBindable,
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
          disabled: { reason: 'unavailable' },
        });
        continue;
      }
      const definition: PlanToolDefinition = {
        ...liveTool,
        name: tool.name,
        description:
          list && tool.name === agentsSdk.Constants.TOOL_SEARCH
            ? `${tool.description ?? ''}\n\n${describeDeferredTools(list)}`
            : tool.description,
        parameters: tool.parameters,
      };
      if (liveTool == null) {
        definition.disabled = { reason };
        registryEntries.push({ ...(registry?.get(tool.name) ?? tool), disabled: { reason } });
      }
      bound.push(definition);
    }
  }
  const boundNames = new Set(bound.map(({ name }) => name));
  const unbound = loadedDefinitions(agent)
    .filter(({ name }) => !boundNames.has(name))
    .map((definition) => {
      if (
        definition.defer_loading === true ||
        getToolGroupKey(definition, agent.codeEnvAvailable) == null
      ) {
        return definition;
      }
      const registered = registry?.get(definition.name);
      registryEntries.push({ ...(registered ?? definition), defer_loading: true });
      return { ...definition, defer_loading: true };
    });
  return {
    toolDefinitions: [...unbound, ...bound],
    registryEntries,
    dispatch,
    mcpInstructions: formatMCPServerInstructions(instructions),
    liveMcpInstructions: formatMCPServerInstructions(liveInstructions),
    mcpServers: plannedMcpServers,
    toolContext,
    ownedToolContextKeys,
  };
}

/**
 * The dispatcher policy of an agent its tool plan gave the dispatcher: only the tools its
 * definitions declare deferred are reachable. The run and its `tool_search` both take it, so
 * search offers exactly what the dispatcher accepts. Undefined without the dispatcher.
 */
export function getToolDispatch(
  agent: Pick<ToolPlanAgent, 'toolDispatch' | 'toolDefinitions' | 'toolRegistry'>,
): ToolDispatchOptions | undefined {
  if (agent.toolDispatch !== true) {
    return undefined;
  }
  const dispatchable = new Set<string>();
  for (const def of agent.toolDefinitions ?? []) {
    if (def.defer_loading === true) {
      dispatchable.add(def.name);
    }
  }
  return {
    canDispatch: (name: string) =>
      dispatchable.has(name) ||
      (agent.toolRegistry instanceof LayeredToolRegistry &&
        agent.toolRegistry.isLateDeferredAddition(name)),
  };
}

/**
 * Makes a tool execution context read the agent's tool registry and dispatcher policy when
 * a tool runs: the turn context's tool plan replaces both after initialization.
 */
export function bindToolPlan<T extends object>(
  context: T,
  agent: Pick<ToolPlanAgent, 'toolDispatch' | 'toolDefinitions' | 'toolRegistry'>,
): T & { readonly toolRegistry?: LCToolRegistry; readonly toolDispatch?: ToolDispatchOptions } {
  return Object.defineProperties(context, {
    toolRegistry: { enumerable: true, get: () => agent.toolRegistry },
    toolDispatch: { enumerable: true, get: () => getToolDispatch(agent) },
  });
}

/**
 * Layered view over the live tool registry map: surfaces planned overrides (`disabled`,
 * `defer_loading`) without mutating the underlying live map, while keeping late additions
 * written to the live map (such as attended MCP sign-in tools) immediately visible.
 */
class LayeredToolRegistry extends Map<string, LCTool> {
  /** Keys present in `base` when the plan was applied; keys arriving later are late additions (e.g. MCP sign-in). */
  private readonly initialBaseKeys: Set<string>;
  /** Override keys that were absent from `base` at plan time (e.g. disabled placeholders for unauthenticated tools). */
  private readonly absentAtPlan: Set<string>;

  constructor(
    private readonly base: LCToolRegistry,
    private readonly overrides: Map<string, LCTool>,
  ) {
    super();
    this.initialBaseKeys = new Set(base.keys());
    this.absentAtPlan = new Set<string>();
    for (const key of overrides.keys()) {
      if (!base.has(key)) {
        this.absentAtPlan.add(key);
      }
    }
  }

  /** Whether `key` arrived in `base` after planning as a live, enabled deferred tool (e.g. MCP sign-in). */
  isLateDeferredAddition(key: string): boolean {
    if (this.initialBaseKeys.has(key) || !this.base.has(key)) {
      return false;
    }
    const live = this.base.get(key) as PlanToolDefinition | undefined;
    return live?.defer_loading === true && live.disabled == null;
  }

  private resolveEntry(key: string): LCTool | undefined {
    if (this.absentAtPlan.has(key) && this.base.has(key)) {
      return this.base.get(key);
    }
    return this.overrides.has(key) ? this.overrides.get(key) : this.base.get(key);
  }

  override get size(): number {
    let count = this.base.size;
    for (const key of this.overrides.keys()) {
      if (!this.base.has(key)) {
        count += 1;
      }
    }
    return count;
  }

  override get(key: string): LCTool | undefined {
    return this.resolveEntry(key);
  }

  override has(key: string): boolean {
    return this.overrides.has(key) || this.base.has(key);
  }

  override set(key: string, value: LCTool): this {
    this.overrides.delete(key);
    this.absentAtPlan.delete(key);
    this.base.set(key, value);
    return this;
  }

  override delete(key: string): boolean {
    const removedOverride = this.overrides.delete(key);
    this.absentAtPlan.delete(key);
    const removedBase = this.base.delete(key);
    return removedOverride || removedBase;
  }

  override clear(): void {
    this.overrides.clear();
    this.absentAtPlan.clear();
    this.base.clear();
  }

  override *entries(): MapIterator<[string, LCTool]> {
    for (const [key, value] of this.base.entries()) {
      const resolved =
        this.overrides.has(key) && !this.absentAtPlan.has(key)
          ? (this.overrides.get(key) as LCTool)
          : value;
      yield [key, resolved];
    }
    for (const [key, value] of this.overrides.entries()) {
      if (!this.base.has(key)) {
        yield [key, value];
      }
    }
  }

  override *keys(): MapIterator<string> {
    for (const [key] of this.entries()) {
      yield key;
    }
  }

  override *values(): MapIterator<LCTool> {
    for (const [, value] of this.entries()) {
      yield value;
    }
  }

  override [Symbol.iterator](): MapIterator<[string, LCTool]> {
    return this.entries();
  }

  override forEach(
    callbackfn: (value: LCTool, key: string, map: Map<string, LCTool>) => void,
    thisArg?: unknown,
  ): void {
    for (const [key, value] of this.entries()) {
      callbackfn.call(thisArg, value, key, this);
    }
  }
}

/** Applies a tool plan to the agent the run is built from, keeping the loaded tools aside. */
export function applyToolPlan(agent: ToolPlanAgent, plan: ToolPlan): void {
  agent.liveTools ??= {
    toolDefinitions: agent.toolDefinitions,
    toolRegistry: agent.toolRegistry,
    toolContextMap: agent.toolContextMap != null ? { ...agent.toolContextMap } : undefined,
    instructions: agent.instructions,
    mcpInstructions: plan.liveMcpInstructions,
  };
  agent.toolDefinitions = plan.toolDefinitions;
  if (plan.registryEntries.length > 0 || (plan.dispatch && agent.liveTools.toolRegistry != null)) {
    const base = agent.liveTools.toolRegistry ?? new Map<string, LCTool>();
    const overrides = new Map<string, LCTool>(
      plan.registryEntries.map((entry): [string, LCTool] => [entry.name, entry]),
    );
    agent.toolRegistry = new LayeredToolRegistry(base, overrides);
  }
  agent.toolDispatch = plan.dispatch || undefined;
  /** Built-in instructions owned by the plan come from the anchor; pre-deferred built-ins keep theirs. */
  const ungrouped = Object.entries(agent.toolContextMap ?? {}).filter(
    ([name]) => !plan.ownedToolContextKeys.has(name),
  );
  agent.toolContextMap = { ...Object.fromEntries(ungrouped), ...plan.toolContext };
}

/**
 * Why the live tools cannot keep the anchored `tools` byte for byte, if they
 * cannot: an anchored tool gained or lost a schema-profile parameter (tool
 * intents, background runs), a group the dispatcher cannot reach was enabled, or an
 * anchored MCP server became hidden or removed/revoked from the user, so its schemas
 * and instructions must leave the prompt. A loaded group with a hidden name is a
 * user-sourced server: it stays.
 */
export function findToolResets(
  anchor: readonly IContextEntry[],
  toolGroups: LiveToolGroups,
): string[] {
  const reasons = new Set<string>();
  const liveByName = byToolName(toolGroups.groups);
  const anchored = new Set<string>();
  for (const { key, value } of anchor) {
    if (isListKey(key) && isInaccessibleMCPGroup(key, toolGroups)) {
      reasons.add('mcp_hidden');
    }
    const group = isToolGroupKey(key) ? readGroupValue(value) : undefined;
    if (group == null) {
      continue;
    }
    anchored.add(key);
    const owners = anchoredServerNames(group);
    if (isInaccessibleMCPGroup(key, toolGroups, owners)) {
      reasons.add('mcp_hidden');
    } else if (
      isAdminHiddenToolGroup(key, toolGroups.adminToolFilter) ||
      hasMCPKeyOwnerChanged(key, toolGroups, owners)
    ) {
      reasons.add('tools');
    }
    for (const tool of group.tools) {
      if (toolGroups.nonBindableTools?.has(tool.name) === true) {
        reasons.add('tools');
      }
      const liveTool = liveByName.get(tool.name);
      if (
        liveTool != null &&
        schemaProfile(liveTool.parameters) !== schemaProfile(tool.parameters)
      ) {
        reasons.add('tool_profile');
      }
    }
  }
  for (const key of toolGroups.groups.keys()) {
    if (isBuiltinKey(key) && isUndispatchable(builtinName(key)) && !anchored.has(key)) {
      reasons.add('tools');
    }
  }
  return [...reasons];
}

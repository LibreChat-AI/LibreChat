import {
  Constants,
  actionDelimiter,
  isActionTool,
  ResourceType,
  PermissionBits,
  splitMCPToolKey,
  buildServerNameAliases,
} from 'librechat-data-provider';
import type { AgentToolResources } from 'librechat-data-provider';
import type { AgentMCPGrant } from '@librechat/data-schemas';
import type { ParsedServerConfig } from '~/mcp/types';
import { normalizeToolResourceFiles } from './orphans';
import { getSdkAgentWriteErrorStatus } from './sdk';
import { retainAgentMCPGrants } from './grants';
import { isUserSourced } from '~/mcp/utils';

type ResourceId = { toString(): string };

/** The registry fields the restore gate reads for an approved MCP tool. */
export type RestoredServerConfig = Pick<ParsedServerConfig, 'consumeOnly' | 'source' | 'dbId'>;

/** The agent a version is restored onto, as read before the restore. */
export interface AgentRestoreTarget {
  _id: { toString(): string };
  tools?: string[] | null;
  actions?: string[] | null;
  mcpServerNames?: string[] | null;
  mcpServerGrants?: AgentMCPGrant[] | null;
  updatedAt?: Date;
  tool_resources?: AgentToolResources;
}

/** Strips, in place, file references this user may not restore; resolves to how many. */
export type PruneRestoredFiles = (params: {
  tool_resources: AgentToolResources;
  ownerIds: string;
  existingToolResources?: AgentToolResources;
  logPrefix: string;
}) => Promise<number>;

/** What the caller's tool authorizer receives for a restore. */
export interface RestoredToolsAuthorization {
  tools: string[];
  /** The agent's current tools; only these may survive a registry outage. */
  existingTools: string[];
  /** Filled with the raw server name of every approved MCP tool. */
  resolvedServerNames: Set<string>;
  resolvedServerGrants?: Map<string, AgentMCPGrant>;
  /**
   * Final gate for every MCP tool the registry approved. Re-checks tools on DB-backed servers
   * the agent does not use now, against the user's live access to the server itself.
   */
  admitMCPTool: (
    tool: string,
    serverName: string,
    config: RestoredServerConfig | undefined,
  ) => Promise<boolean>;
}

export interface AuthorizeAgentRestoreParams {
  agent: AgentRestoreTarget;
  /** The snapshot's `tools`, unvalidated. */
  versionTools: unknown;
  /** The snapshot's action references, used to recognize historical Action tool keys. */
  versionActions?: unknown;
  /** The snapshot's `tool_resources`, unvalidated. */
  versionToolResources?: AgentToolResources;
  userId: string;
  pruneFiles: PruneRestoredFiles;
  authorizeTools: (request: RestoredToolsAuthorization) => Promise<string[]>;
  /** The requesting user's live effective permission bits per resource id. */
  getPermissions: (
    resourceType: ResourceType,
    resourceIds: ResourceId[],
  ) => Promise<Map<string, number>>;
}

/** Options for `revertAgentVersion` that pin the restore to what was authorized. */
export interface AgentRestorePlan {
  tools?: string[];
  mcpServerNames?: string[];
  mcpServerGrants?: AgentMCPGrant[];
  /** Set only when the file lists the restore would write have to change first. */
  tool_resources?: AgentToolResources;
  expectedUpdatedAt?: Date;
}

export interface RestoredMCPServerNamesParams {
  /** Tools the restore will persist, already authorized for the requesting user. */
  tools: readonly string[];
  /** The agent's tools before the restore. */
  existingTools: readonly string[];
  /** Server names resolved while authorizing the restored tools. */
  resolvedServerNames: Iterable<string>;
  /** The agent's index before the restore; never the snapshot's, which is unverified. */
  priorNames: readonly string[];
}

const isMCPToolKey = (tool: unknown): tool is string =>
  typeof tool === 'string' && tool.includes(Constants.mcp_delimiter) && !isActionTool(tool);

/** A saved Action domain may contain the MCP delimiter. Omit those ambiguous Action keys
 * during restore so the restorer's server access cannot mint a grant on the shared agent.
 */
function excludeAmbiguousActionTools(tools: string[], actions: unknown): string[] {
  if (!Array.isArray(actions)) return tools;
  const domains = new Set<string>();
  for (const action of actions) {
    if (typeof action !== 'string') continue;
    const separator = action.lastIndexOf(actionDelimiter);
    if (separator < 0) continue;
    const domain = action.slice(0, separator);
    if (domain.includes(Constants.mcp_delimiter)) domains.add(domain);
  }
  if (!domains.size) return tools;

  return tools.filter((tool) => {
    if (!isMCPToolKey(tool)) return true;
    let separator = tool.indexOf(actionDelimiter);
    while (separator >= 0) {
      if (domains.has(tool.slice(separator + actionDelimiter.length))) return false;
      separator = tool.indexOf(actionDelimiter, separator + actionDelimiter.length);
    }
    return true;
  });
}

/** Prior raw server names that some MCP tool in `tools` resolves to, via normalized aliases. */
function matchPriorServerNames(
  tools: readonly string[],
  priorNames: readonly string[],
): Set<string> {
  const matched = new Set<string>();
  const aliases = buildServerNameAliases(priorNames);
  const aliasKeys = Array.from(aliases.keys());
  if (aliasKeys.length === 0) {
    return matched;
  }
  for (const tool of tools) {
    if (!isMCPToolKey(tool)) {
      continue;
    }
    const [, serverName] = splitMCPToolKey(tool, aliasKeys);
    const rawName = serverName != null ? aliases.get(serverName) : undefined;
    if (rawName) {
      matched.add(rawName);
    }
  }
  return matched;
}

/**
 * Builds the `mcpServerNames` index for a version restore from authorized sources only:
 * names resolved while authorizing the restored tools, plus the agent's pre-restore names
 * that a tool it already had still resolves to. Tool keys embed normalized server names,
 * so prior raw names are matched through their normalized aliases.
 *
 * When MCP tools survive but none resolves (only possible while the registry is
 * unavailable, which admits nothing beyond the agent's current tools), the pre-restore
 * index is kept: it grants nothing the agent did not already grant, whereas deriving
 * names from tool keys could name an unrelated server.
 */
export function resolveRestoredMCPServerNames({
  tools,
  existingTools,
  resolvedServerNames,
  priorNames,
}: RestoredMCPServerNamesParams): string[] {
  const existingToolSet = new Set(existingTools);
  const names = new Set(resolvedServerNames);
  for (const name of matchPriorServerNames(
    tools.filter((tool) => existingToolSet.has(tool)),
    priorNames,
  )) {
    names.add(name);
  }
  if (names.size === 0 && tools.some(isMCPToolKey)) {
    return [...priorNames];
  }
  return Array.from(names);
}

const canView = (permissions: Map<string, number>, id: ResourceId): boolean =>
  ((permissions.get(id.toString()) ?? 0) & PermissionBits.VIEW) !== 0;

/**
 * The file lists the restore must write instead of the ones it would carry over, so a
 * reference cleanup is part of the restore write and never a later one that could drop
 * an upload landing in between.
 */
async function resolveRestoredFiles({
  agent,
  versionToolResources,
  userId,
  pruneFiles,
}: Pick<
  AuthorizeAgentRestoreParams,
  'agent' | 'versionToolResources' | 'userId' | 'pruneFiles'
>): Promise<AgentToolResources | undefined> {
  const source = versionToolResources ?? agent.tool_resources;
  if (!source) return undefined;

  const hydrated = Object.values(source).some((resource) => Array.isArray(resource?.files));
  const files: AgentToolResources = Object.fromEntries(
    Object.entries(source).map(([key, resource]) => [key, { ...resource }]),
  );
  normalizeToolResourceFiles(files);
  const removed = await pruneFiles({
    tool_resources: files,
    ownerIds: userId,
    existingToolResources: agent.tool_resources,
    logPrefix: '[/Agents/:id/revert]',
  });
  return hydrated || removed > 0 ? files : undefined;
}

/**
 * Authorizes a version restore against the agent as it stands, before anything is written.
 *
 * Agent-scoped MCP access is granted from `mcpServerNames`, so the restore must not be
 * judged against the snapshot's index (it would vouch for itself), nor admit a tool on a
 * cached registry view. A tool on a DB-backed server is admitted when the agent has it now and
 * its server is indexed, or when the user holds a live grant on the server itself. Access
 * through an agent, this one or another, does not let a user attach a tool.
 */
export async function authorizeAgentRestore({
  agent,
  versionTools,
  versionActions,
  versionToolResources,
  userId,
  pruneFiles,
  authorizeTools,
  getPermissions,
}: AuthorizeAgentRestoreParams): Promise<AgentRestorePlan> {
  const plan: AgentRestorePlan = { expectedUpdatedAt: agent.updatedAt };
  const files = await resolveRestoredFiles({ agent, versionToolResources, userId, pruneFiles });
  if (files) plan.tool_resources = files;
  const existingTools = agent.tools ?? [];
  const snapshotHasTools = Array.isArray(versionTools);
  const restoredTools = excludeAmbiguousActionTools(
    snapshotHasTools
      ? versionTools.filter((tool): tool is string => typeof tool === 'string')
      : existingTools,
    Array.isArray(versionActions) ? versionActions : agent.actions,
  );
  if (restoredTools.length === 0) {
    return snapshotHasTools || restoredTools !== existingTools
      ? { ...plan, tools: [], mcpServerNames: [], mcpServerGrants: [] }
      : plan;
  }

  const currentTools = new Set(existingTools);
  const priorNames = agent.mcpServerNames ?? [];
  /** Servers the agent demonstrably uses now: a current tool still resolves to the name.
   *  Holding a tool is not enough on its own: an unindexed tool (a legacy agent) would
   *  otherwise skip the live check and have its server added to the index. */
  const activeServerNames = matchPriorServerNames(existingTools, priorNames);

  /** Looked up once per server, however many of its tools are restored. */
  const direct = new Map<string, Promise<boolean>>();
  const hasDirectAccess = (dbId: string): Promise<boolean> => {
    let access = direct.get(dbId);
    if (!access) {
      access = getPermissions(ResourceType.MCPSERVER, [dbId]).then((map) => canView(map, dbId));
      direct.set(dbId, access);
    }
    return access;
  };

  const admitMCPTool = async (
    tool: string,
    serverName: string,
    config: RestoredServerConfig | undefined,
  ): Promise<boolean> => {
    if (!config || !isUserSourced(config)) {
      return true;
    }
    if (currentTools.has(tool) && activeServerNames.has(serverName)) {
      return true;
    }
    return config.dbId ? hasDirectAccess(config.dbId) : false;
  };

  const resolvedServerNames = new Set<string>();
  const resolvedServerGrants = new Map<string, AgentMCPGrant>();
  const tools = await authorizeTools({
    tools: restoredTools,
    existingTools,
    resolvedServerNames,
    resolvedServerGrants,
    admitMCPTool,
  });

  const mcpServerNames = resolveRestoredMCPServerNames({
    tools,
    existingTools,
    resolvedServerNames,
    priorNames,
  });
  const prior = agent.mcpServerGrants;
  const priorGrants = new Set(prior?.map((grant) => grant.name));
  /** Retaining a tool whose server has no grant is not proof that its author can grant it. */
  for (const name of activeServerNames) {
    if (!priorGrants.has(name) && resolvedServerGrants.get(name)?.source === 'user') {
      resolvedServerGrants.delete(name);
    }
  }
  const grants = retainAgentMCPGrants(mcpServerNames, resolvedServerGrants, prior ?? []);
  return {
    ...plan,
    tools,
    mcpServerNames,
    ...(prior != null || grants.length > 0 || mcpServerNames.length === 0
      ? { mcpServerGrants: grants }
      : {}),
  };
}

/** Refusals a restore answers with their own status: the agent moved, or the write does not fit. */
const RESTORE_REFUSALS: ReadonlySet<unknown> = new Set([409, 413]);

export function getAgentRestoreErrorStatus(error: unknown): number {
  if (typeof error === 'object' && error !== null && 'statusCode' in error) {
    const { statusCode } = error;
    if (typeof statusCode === 'number' && RESTORE_REFUSALS.has(statusCode)) return statusCode;
  }
  return getSdkAgentWriteErrorStatus(error);
}

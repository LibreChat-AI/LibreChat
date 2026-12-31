import { logger } from '@librechat/data-schemas';
import {
  Constants,
  AuthTypeEnum,
  actionDelimiter,
  isActionTool,
  ResourceType,
  PermissionBits,
  AgentCapabilities,
  splitMCPToolKey,
  buildServerNameAliases,
} from 'librechat-data-provider';
import type { AgentToolOptions, AgentToolResources } from 'librechat-data-provider';
import type { AllMethods, AppConfig, AgentMCPGrant } from '@librechat/data-schemas';
import type { AgentPictures, StoredAgentAvatar } from '~/storage/replaced';
import type { AdminToolFilterConfig } from '~/tools/filter';
import type { ParsedServerConfig } from '~/mcp/types';
import {
  getActionDomainKeys,
  getAttachedActionDomainKeys,
  isActionToolForAttachedDomain,
  legacyActionDomainEncode,
} from '~/actions/update';
import { extractActionIds, getSpecOperationNames, parseActionRef } from '~/actions/tools';
import { resolveActionDestination } from '~/actions/domains';
import { normalizeToolResourceFiles } from './orphans';
import { isActionDomainAllowed } from '~/auth/domain';
import { getSdkAgentWriteErrorStatus } from './sdk';
import { hiddenSavedTools } from '~/tools/filter';
import { retainAgentMCPGrants } from './grants';
import { isUserSourced } from '~/mcp/utils';

type ResourceId = { toString(): string };

/** The registry fields the restore gate reads for an approved MCP tool. */
export type RestoredServerConfig = Pick<ParsedServerConfig, 'consumeOnly' | 'source' | 'dbId'>;

/** Stored Action document fields read when authorizing and reconciling a version restore. */
export interface RestoredActionRecord {
  action_id: string;
  agent_id?: string;
  user?: ResourceId | string | null;
  metadata?: {
    domain?: string;
    raw_spec?: string;
    auth?: {
      type?: string;
      authorization_url?: string;
      client_url?: string;
    };
  } | null;
}

/** The agent a version is restored onto, as read before the restore. */
export interface AgentRestoreTarget {
  _id: { toString(): string };
  id?: string;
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
  hiddenSavedTools?: ReadonlySet<string>;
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
  /** The snapshot's action references, used to validate and reconcile restored Action tools. */
  versionActions?: unknown;
  /** The snapshot's `tool_resources`, unvalidated. */
  versionToolResources?: AgentToolResources;
  /** The snapshot's `tool_options`, remapped when a surviving action's domain changed. */
  versionToolOptions?: AgentToolOptions;
  /** Live Action documents fetched for this agent matching `versionActions`. */
  storedActions?: readonly RestoredActionRecord[];
  /** Deployment config used to derive default action capability and origin policy when not overridden. */
  config?: Pick<AppConfig, 'actions' | 'endpoints'> & AdminToolFilterConfig;
  /** Whether the deployment allows Agent Actions (`true` when capabilities are omitted). */
  actionsEnabled?: boolean;
  /** Encodes an action's domain the same way `POST /agents/actions/:agent_id` does. */
  encodeActionDomain?: (domain: string) => Promise<string>;
  /** Validates an action's destination and OAuth URLs against current deployment policy. */
  isActionOriginAllowed?: (action: RestoredActionRecord) => Promise<boolean>;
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
  actions?: string[];
  tool_options?: AgentToolOptions;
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

/** Whether Agent Actions are enabled in `endpoints.agents.capabilities` (default true). */
export function isActionsCapabilityEnabled(
  config: Pick<AppConfig, 'endpoints'> | undefined,
): boolean {
  const capabilities = config?.endpoints?.agents?.capabilities;
  if (!Array.isArray(capabilities)) {
    return true;
  }
  return capabilities.includes(AgentCapabilities.actions);
}

/** Builds a policy checker for restored Actions matching domain, SSRF, and OAuth URL rules. */
export function createActionOriginChecker(
  config: Pick<AppConfig, 'actions'> | undefined,
): (action: RestoredActionRecord) => Promise<boolean> {
  const { allowedDomains, allowedAddresses } = config?.actions ?? {};
  return async (action: RestoredActionRecord): Promise<boolean> => {
    const domain = action.metadata?.domain;
    if (!domain) {
      return false;
    }
    const rawSpec = action.metadata?.raw_spec;
    const target = rawSpec ? resolveActionDestination(domain, rawSpec) : null;
    if (rawSpec && !target) {
      return false;
    }
    const urlsToCheck = [target?.origin ?? domain];
    const auth = action.metadata?.auth;
    if (auth?.type === AuthTypeEnum.OAuth) {
      if (auth.authorization_url) {
        urlsToCheck.push(auth.authorization_url);
      }
      if (auth.client_url) {
        urlsToCheck.push(auth.client_url);
      }
    }
    const verdicts = await Promise.all(
      urlsToCheck.map((url) => isActionDomainAllowed(url, allowedDomains, allowedAddresses)),
    );
    return verdicts.every(Boolean);
  };
}

/**
 * Authorizes and reconciles a snapshot's `actions` and action tool names against live Action
 * documents. Deleted, cross-agent, policy-disallowed, and unowned detached actions are pruned;
 * surviving actions whose domain or OpenAPI operations changed are reconciled to the live record.
 */
async function resolveRestoredActions({
  agent,
  versionActions,
  snapshotTools,
  explicitVersionTools,
  storedActions = [],
  actionsEnabled = true,
  encodeActionDomain,
  isActionOriginAllowed,
  userId,
}: {
  agent: AgentRestoreTarget;
  versionActions: unknown;
  snapshotTools: string[];
  explicitVersionTools?: readonly string[];
  storedActions?: readonly RestoredActionRecord[];
  actionsEnabled?: boolean;
  encodeActionDomain?: (domain: string) => Promise<string>;
  isActionOriginAllowed?: (action: RestoredActionRecord) => Promise<boolean>;
  userId: string;
}): Promise<{
  actions?: string[];
  actionTools: string[];
  renamedTools: Map<string, string>;
  prunedCount: number;
}> {
  const existingActionTools = new Set(
    (agent.tools ?? []).filter((tool): tool is string => isActionTool(tool)),
  );
  const existingAttachedDomains = getAttachedActionDomainKeys(agent.actions);
  const explicitActionTools = (explicitVersionTools ?? []).filter((tool) => isActionTool(tool));
  const collectPreservedLegacyTools = (
    excludedDomains: ReadonlySet<string>,
    seen: Set<string>,
  ): string[] => {
    const preserved: string[] = [];
    for (const tool of explicitActionTools) {
      if (
        !seen.has(tool) &&
        existingActionTools.has(tool) &&
        !isActionToolForAttachedDomain(tool, existingAttachedDomains) &&
        !isActionToolForAttachedDomain(tool, excludedDomains)
      ) {
        seen.add(tool);
        preserved.push(tool);
      }
    }
    return preserved;
  };

  if (!Array.isArray(versionActions)) {
    return {
      actions: undefined,
      actionTools: collectPreservedLegacyTools(new Set(), new Set()),
      renamedTools: new Map(),
      prunedCount: 0,
    };
  }
  if (versionActions.length === 0) {
    return {
      actions: [],
      actionTools: [],
      renamedTools: new Map(),
      prunedCount: 0,
    };
  }

  const storedById = new Map<string, RestoredActionRecord>();
  for (const record of storedActions) {
    if (!record?.action_id) {
      continue;
    }
    if (agent.id != null && record.agent_id != null && record.agent_id !== agent.id) {
      continue;
    }
    storedById.set(record.action_id, record);
  }

  const currentActionIds = new Set(extractActionIds(agent.actions));
  const seenIds = new Set<string>();
  const candidates: Array<{
    refDomain: string;
    actionId: string;
    stored: RestoredActionRecord;
    alreadyAttached: boolean;
  }> = [];
  const prunedDomains = new Set<string>();
  let prunedCount = 0;

  for (const entry of versionActions) {
    const parsed = parseActionRef(entry);
    if (!parsed) {
      prunedCount += 1;
      continue;
    }
    if (seenIds.has(parsed.actionId)) {
      continue;
    }
    seenIds.add(parsed.actionId);

    const stored = storedById.get(parsed.actionId);
    if (!stored) {
      prunedCount += 1;
      prunedDomains.add(parsed.domain);
      continue;
    }

    const alreadyAttached = currentActionIds.has(parsed.actionId);
    const ownsAction = stored.user != null && String(stored.user) === String(userId);
    if (!alreadyAttached && (!ownsAction || actionsEnabled === false)) {
      prunedCount += 1;
      prunedDomains.add(parsed.domain);
      continue;
    }

    candidates.push({
      refDomain: parsed.domain,
      actionId: parsed.actionId,
      stored,
      alreadyAttached,
    });
  }

  const originVerdicts = isActionOriginAllowed
    ? await Promise.all(
        candidates.map((candidate) =>
          candidate.alreadyAttached
            ? Promise.resolve(true)
            : isActionOriginAllowed(candidate.stored),
        ),
      )
    : candidates.map(() => true);

  const admitted: Array<{ refDomain: string; actionId: string; stored: RestoredActionRecord }> = [];
  candidates.forEach((candidate, index) => {
    if (originVerdicts[index]) {
      admitted.push({
        refDomain: candidate.refDomain,
        actionId: candidate.actionId,
        stored: candidate.stored,
      });
    } else {
      prunedCount += 1;
      prunedDomains.add(candidate.refDomain);
    }
  });

  if (prunedCount > 0) {
    logger.warn(`[/Agents/:id/revert] Pruning ${prunedCount} unavailable action reference(s)`);
  }

  const encodedDomains = await Promise.all(
    admitted.map(({ refDomain, stored }) => {
      const liveDomain = stored.metadata?.domain;
      if (!liveDomain) {
        return Promise.resolve(refDomain);
      }
      return encodeActionDomain
        ? encodeActionDomain(liveDomain)
        : Promise.resolve(legacyActionDomainEncode(liveDomain));
    }),
  );

  const snapshotToolSet = new Set(snapshotTools);
  const actionRefs: string[] = [];
  const actionTools: string[] = [];
  const renamedTools = new Map<string, string>();
  const seenTools = new Set<string>();
  const addTool = (tool: string): void => {
    if (!seenTools.has(tool)) {
      seenTools.add(tool);
      actionTools.push(tool);
    }
  };

  for (let index = 0; index < admitted.length; index++) {
    const { refDomain, actionId, stored } = admitted[index];
    const liveDomain = stored.metadata?.domain;
    const encodedDomain = encodedDomains[index];
    const legacyDomain = liveDomain ? legacyActionDomainEncode(liveDomain) : '';
    const domainUnchanged =
      encodedDomain === refDomain || legacyDomain === refDomain || liveDomain === refDomain;
    const effectiveDomain = domainUnchanged ? refDomain : encodedDomain;
    actionRefs.push(`${effectiveDomain}${actionDelimiter}${actionId}`);

    const specOps = getSpecOperationNames(stored.metadata?.raw_spec);
    if (specOps.length > 0) {
      const candidateDomains = new Set(
        [
          ...getActionDomainKeys(refDomain),
          ...getActionDomainKeys(encodedDomain),
          ...getActionDomainKeys(liveDomain),
          legacyDomain,
        ].filter(Boolean),
      );
      const snapshotOpsForAction = new Map<string, string>();
      for (const tool of snapshotTools) {
        if (!isActionTool(tool)) {
          continue;
        }
        const match = matchActionToolDomain(tool, candidateDomains);
        if (match && !snapshotOpsForAction.has(match.op)) {
          snapshotOpsForAction.set(match.op, tool);
        }
      }

      for (const opName of specOps) {
        const priorTool = snapshotOpsForAction.get(opName);
        if (!priorTool) {
          continue;
        }
        const currentKey = `${opName}${actionDelimiter}${encodedDomain}`;
        const snapshotRefKey = `${opName}${actionDelimiter}${refDomain}`;
        const legacyKey = legacyDomain ? `${opName}${actionDelimiter}${legacyDomain}` : '';
        if (domainUnchanged && snapshotToolSet.has(snapshotRefKey)) {
          addTool(snapshotRefKey);
        } else if (domainUnchanged && legacyKey && snapshotToolSet.has(legacyKey)) {
          addTool(legacyKey);
        } else if (domainUnchanged && snapshotToolSet.has(priorTool)) {
          addTool(priorTool);
        } else {
          addTool(currentKey);
          if (priorTool !== currentKey) {
            renamedTools.set(priorTool, currentKey);
          }
        }
      }
      continue;
    }

    /** Legacy Action without `raw_spec`: keep domain-matched snapshot tools only when no
     *  pruned sibling shared the same encoded domain (otherwise tools cannot be attributed). */
    if (!prunedDomains.has(refDomain) && !prunedDomains.has(encodedDomain)) {
      const allowedDomains = new Set(
        [effectiveDomain, encodedDomain, domainUnchanged ? legacyDomain : ''].filter(Boolean),
      );
      for (const tool of snapshotTools) {
        if (!isActionTool(tool)) {
          continue;
        }
        if (matchActionToolDomain(tool, allowedDomains)) {
          addTool(tool);
        }
      }
    }
  }

  const excludedDomains = new Set<string>(prunedDomains);
  for (const ref of actionRefs) {
    const parsed = parseActionRef(ref);
    if (parsed) {
      for (const key of getActionDomainKeys(parsed.domain)) {
        excludedDomains.add(key);
      }
    }
  }
  for (const tool of collectPreservedLegacyTools(excludedDomains, seenTools)) {
    actionTools.push(tool);
  }

  return { actions: actionRefs, actionTools, renamedTools, prunedCount };
}

function matchActionToolDomain(
  tool: string,
  domains: ReadonlySet<string>,
): { op: string; domain: string } | null {
  let matchedDomain = '';
  for (const domain of domains) {
    const suffix = `${actionDelimiter}${domain}`;
    if (
      tool.length > suffix.length &&
      tool.endsWith(suffix) &&
      domain.length > matchedDomain.length
    ) {
      matchedDomain = domain;
    }
  }
  if (!matchedDomain) {
    return null;
  }
  return {
    op: tool.slice(0, tool.length - actionDelimiter.length - matchedDomain.length),
    domain: matchedDomain,
  };
}

function remapRenamedToolOptions(
  versionToolOptions: AgentToolOptions | undefined,
  renamedTools: Map<string, string>,
): AgentToolOptions | undefined {
  if (!versionToolOptions || renamedTools.size === 0) {
    return undefined;
  }
  let changed = false;
  const remapped: AgentToolOptions = {};
  for (const [key, value] of Object.entries(versionToolOptions)) {
    const nextKey = renamedTools.get(key) ?? key;
    if (nextKey !== key) {
      changed = true;
    }
    if (!Object.prototype.hasOwnProperty.call(remapped, nextKey)) {
      remapped[nextKey] = value;
    }
  }
  return changed ? remapped : undefined;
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
  versionToolOptions,
  storedActions,
  config,
  actionsEnabled,
  encodeActionDomain,
  isActionOriginAllowed,
  userId,
  pruneFiles,
  authorizeTools,
  getPermissions,
}: AuthorizeAgentRestoreParams): Promise<AgentRestorePlan> {
  const effectiveActionsEnabled = actionsEnabled ?? isActionsCapabilityEnabled(config);
  const effectiveOriginChecker =
    isActionOriginAllowed ?? (config ? createActionOriginChecker(config) : undefined);
  const plan: AgentRestorePlan = { expectedUpdatedAt: agent.updatedAt };
  const files = await resolveRestoredFiles({ agent, versionToolResources, userId, pruneFiles });
  if (files) plan.tool_resources = files;
  const existingTools = agent.tools ?? [];
  const snapshotHasTools = Array.isArray(versionTools);
  const rawTools = snapshotHasTools
    ? versionTools.filter((tool): tool is string => typeof tool === 'string')
    : existingTools;
  const resolvedActions = await resolveRestoredActions({
    agent,
    versionActions,
    snapshotTools: rawTools,
    explicitVersionTools: snapshotHasTools ? rawTools : undefined,
    storedActions,
    actionsEnabled: effectiveActionsEnabled,
    encodeActionDomain,
    isActionOriginAllowed: effectiveOriginChecker,
    userId,
  });
  if (resolvedActions.actions !== undefined) {
    plan.actions = resolvedActions.actions;
  }
  const remappedToolOptions = remapRenamedToolOptions(
    versionToolOptions,
    resolvedActions.renamedTools,
  );
  if (remappedToolOptions !== undefined) {
    plan.tool_options = remappedToolOptions;
  }

  const nonActionTools = excludeAmbiguousActionTools(
    rawTools.filter((tool) => !isActionTool(tool)),
    Array.isArray(versionActions) ? versionActions : agent.actions,
  );
  const restoredTools = [...nonActionTools, ...resolvedActions.actionTools];
  const toolsChanged =
    restoredTools.length !== existingTools.length ||
    restoredTools.some((tool, index) => tool !== existingTools[index]);

  if (restoredTools.length === 0) {
    return snapshotHasTools || toolsChanged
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
    hiddenSavedTools: hiddenSavedTools(rawTools, config),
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

export type VersionRestore = (
  req: { config?: AppConfig; user: { id: string; tenantId?: string } },
  input: {
    agentId: string;
    current?: StoredAgentAvatar | null;
    version: { avatar?: StoredAgentAvatar | null };
    versionIndex: number;
    options: NonNullable<Parameters<AllMethods['revertAgentVersion']>[2]>;
  },
) => ReturnType<AllMethods['revertAgentVersion']>;

/** Restores a version, keeping the current picture when the version's own file is gone. */
export function createVersionRestore(deps: {
  db: Pick<AllMethods, 'revertAgentVersion'>;
  pictures: Pick<AgentPictures, 'keepCurrent'>;
}): VersionRestore {
  return async (req, { agentId, current, version, versionIndex, options }) => {
    const keepAvatar = await deps.pictures.keepCurrent(req, agentId, version.avatar, current);
    return deps.db.revertAgentVersion({ id: agentId }, versionIndex, {
      ...options,
      keepAvatar,
      updatingUserId: req.user.id,
    });
  };
}

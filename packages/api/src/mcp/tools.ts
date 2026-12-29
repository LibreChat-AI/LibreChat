import { logger } from '@librechat/data-schemas';
import { ToolMessage } from '@librechat/agents/langchain/messages';
import { DynamicStructuredTool } from '@librechat/agents/langchain/tools';
import { patchConfig, pickRunnableConfigKeys } from '@langchain/core/runnables';
import { AsyncLocalStorageProviderSingleton } from '@langchain/core/singletons';
import {
  Constants,
  buildServerNameAliases,
  normalizeServerName,
  splitMCPToolKey,
  stripServerNamePrefix,
  stripServerNamePrefixes,
} from 'librechat-data-provider';
import type { JsonSchemaType, SubagentExecutionContext } from '@librechat/agents';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import type { ToolFilter } from 'librechat-data-provider';
import type { LCAvailableTools, LCFunctionTool, ParsedServerConfig } from './types';
import type { MCPClientCapabilityProfile } from './capabilities';
import { canUseAppConnection, isToolAllowed, requiresEphemeralUserConnection } from './utils';
import { assertToolApprovalExecution, withToolApprovalTransport } from '~/tools/approval';
import { cleanMCPToolName, getFilterToolName, getToolListRefusals } from './clean';
import { bindSavedToolAliases, getSavedToolAliases } from './alias';
import { normalizeJsonSchema, resolveJsonSchemaRefs } from './zod';
import { STANDARD_MCP_CAPABILITY_PROFILE } from './capabilities';
export { cleanMCPToolName };
import { getMCPToolCatalogGeneration } from './toolsChanged';
import { isMCPToolResultError } from './status';
import { isToolHiddenFromModel } from './apps';
import { isMCPAllPlaceholder } from './utils';

type DynamicStructuredToolFields = ConstructorParameters<typeof DynamicStructuredTool>[0];
type DynamicStructuredToolFunction = DynamicStructuredToolFields['func'];

export function createMCPStructuredTool(
  func: (
    input: Parameters<DynamicStructuredToolFunction>[0],
    config?: Parameters<DynamicStructuredToolFunction>[2],
  ) => ReturnType<DynamicStructuredToolFunction>,
  fields: Omit<DynamicStructuredToolFields, 'func'>,
): DynamicStructuredTool<unknown> {
  const tool = new DynamicStructuredTool({
    ...fields,
    description: fields.description || `${fields.name} tool`,
    func: async (input, runManager, config) => {
      const invocation = config as typeof config & {
        toolCall?: { id?: string };
        configurable?: { __librechatBackgroundToolInvocation?: boolean };
        metadata?: {
          executingAgentId?: string;
          activeAgentId?: string;
          agentId?: string;
          executionContext?: SubagentExecutionContext;
        };
      };
      const approvalInvocation = await assertToolApprovalExecution(tool, invocation);
      const childConfig = patchConfig(config, { callbacks: runManager?.getChild() });
      const result = await AsyncLocalStorageProviderSingleton.runWithConfig(
        pickRunnableConfigKeys(childConfig),
        () =>
          withToolApprovalTransport(invocation, () => func(input, childConfig), approvalInvocation),
      );
      if (Array.isArray(result) && result.length === 2 && isMCPToolResultError(result)) {
        return [
          new ToolMessage({
            content: result[0],
            artifact: result[1],
            status: 'error',
            tool_call_id: invocation?.toolCall?.id ?? '',
            name: fields.name,
          }),
          result[1],
        ];
      }
      return result;
    },
  });
  return tool;
}

/** `_meta` carries the MCP Apps `ui.visibility` used to hide app-only tools from the model. */
export type MCPToolInput = Pick<Tool, 'name' | 'description'> &
  Partial<Pick<Tool, 'inputSchema' | '_meta'>>;

export interface MCPToolCacheDeps {
  getCachedTools: (options?: {
    userId?: string;
    serverName?: string;
    configGeneration?: string;
    allowLegacyMigration?: boolean;
  }) => Promise<LCAvailableTools | null>;
  updateCachedGlobalTools?: (
    update: (tools: LCAvailableTools) => LCAvailableTools,
  ) => Promise<void>;
  setCachedTools: (
    tools: LCAvailableTools,
    options?: { userId?: string; serverName?: string; configGeneration?: string },
  ) => Promise<boolean>;
  setCachedToolsIfCurrent?: (
    tools: LCAvailableTools,
    options: {
      userId: string;
      serverName: string;
      configGeneration: string;
      publicationGeneration: string;
    },
  ) => Promise<boolean>;
  getCachedAppServerTools: (
    serverName: string,
    configGeneration: string,
  ) => Promise<LCAvailableTools | null>;
  setCachedAppServerTools: (
    serverName: string,
    configGeneration: string,
    tools: LCAvailableTools,
    publicationRevision?: string,
  ) => Promise<boolean>;
  getServerConfig: (serverName: string, userId?: string) => Promise<ParsedServerConfig | undefined>;
  getAllServerConfigs?: () => Promise<Record<string, ParsedServerConfig>>;
  isAppServerConfig?: (serverName: string, effectiveConfig: ParsedServerConfig) => Promise<boolean>;
}

export interface MCPToolCacheService {
  updateMCPServerTools: (params: {
    userId?: string;
    serverName: string;
    tools: MCPToolInput[] | null;
    serverConfig?: ParsedServerConfig;
    publicationGeneration?: string;
    publicationRevision?: string;
    capabilityProfile?: MCPClientCapabilityProfile;
  }) => Promise<LCAvailableTools | null>;
  syncStaticTools: (staticTools: LCAvailableTools) => Promise<void>;
  mergeAppTools: (appTools: LCAvailableTools, staticTools: LCAvailableTools) => Promise<void>;
  replaceAppServerTools: (params: {
    serverName: string;
    serverTools: LCAvailableTools;
    publicationGeneration?: string;
    publicationRevision?: string;
  }) => Promise<boolean>;
  cacheMCPServerTools: (params: {
    userId: string;
    serverName: string;
    serverTools: LCAvailableTools;
    serverConfig?: ParsedServerConfig;
    publicationGeneration?: string;
    publicationRevision?: string;
    capabilityProfile?: MCPClientCapabilityProfile;
  }) => Promise<void>;
  getMCPServerTools: (
    userId: string,
    serverName: string,
    serverConfig?: ParsedServerConfig,
    capabilityProfile?: MCPClientCapabilityProfile,
  ) => Promise<LCAvailableTools | null>;
}

interface CatalogLookupMeta {
  /** Saved original or prefix-stripped tool part -> current clean catalog key (null = ambiguous). */
  bySavedPart: Map<string, string | null>;
  /** Current clean catalog key -> saved original/stripped tool parts (server-side only). */
  savedPartsByKey: Map<string, string[]>;
  /** Refused tool part (clean, raw, or stripped) -> human-readable refusal message (no secret). */
  refusals: Map<string, string>;
}

const catalogMeta = new WeakMap<object, CatalogLookupMeta>();
export { bindSavedToolAliases, getSavedToolAliases };

export interface MCPCatalogEntryLike {
  function?: {
    name?: string;
    description?: string;
    parameters?: JsonSchemaType;
  };
  serverToolName?: string;
}

export interface ResolvedMCPCatalogTool<T extends MCPCatalogEntryLike = MCPCatalogEntryLike> {
  /** Current clean key in `catalog`. */
  key: string;
  /** Tool part of `key` without `_mcp_<normalizedServer>`. */
  toolName: string;
  /** Clean upstream tool name (`entry.serverToolName ?? toolName`; connection maps to wire name). */
  serverToolName: string;
  /** Matched catalog entry. */
  entry: T;
  /** True when matched via a legacy prefix-stripped key (not secret-cleaned). */
  stripped: boolean;
  /** True when matched via a saved original/stripped name of a secret-renamed tool. */
  cleaned: boolean;
  /** Saved original/stripped tool parts for this cleaned tool (server-side only). */
  savedToolParts?: readonly string[];
}

/**
 * Shared server-side lookup from a saved MCP tool key (current, raw-server, prefix-stripped, or
 * original name before cleaning) to its one current catalog entry. Raw names never leave the server.
 */
export function resolveMCPCatalogTool<T extends MCPCatalogEntryLike>(
  catalog: Record<string, T> | null | undefined,
  toolKey: string,
  serverName: string,
  serverCandidates?: readonly string[],
  options?: { requireFunction?: boolean },
): ResolvedMCPCatalogTool<T> | undefined {
  if (!catalog) return undefined;
  const requireFn = options?.requireFunction !== false;
  const isValid = (entry: T | undefined): entry is T =>
    entry != null && (!requireFn || entry.function != null);
  const keyServerName = normalizeServerName(serverName);
  const suffix = `${Constants.mcp_delimiter}${keyServerName}`;
  const candidates = serverCandidates?.length
    ? [...new Set([...serverCandidates, serverName, keyServerName])]
    : [serverName, keyServerName];
  const [toolPart] = splitMCPToolKey(toolKey, candidates);
  const canonicalKey = `${toolPart}${suffix}`;
  const meta = catalogMeta.get(catalog);

  let directKey: string | undefined;
  if (isValid(catalog[toolKey])) directKey = toolKey;
  else if (isValid(catalog[canonicalKey])) directKey = canonicalKey;
  if (directKey != null) {
    const entry = catalog[directKey];
    const keyPart = directKey.endsWith(suffix) ? directKey.slice(0, -suffix.length) : toolPart;
    return {
      key: directKey,
      toolName: keyPart,
      serverToolName: entry.serverToolName ?? keyPart,
      entry,
      stripped: false,
      cleaned: false,
      savedToolParts: meta?.savedPartsByKey.get(directKey),
    };
  }

  const strippedPart = stripServerNamePrefix(toolPart, keyServerName);
  if (strippedPart !== toolPart) {
    const strippedKey = `${strippedPart}${suffix}`;
    const entry = catalog[strippedKey];
    if (isValid(entry) && entry.serverToolName === toolPart) {
      return {
        key: strippedKey,
        toolName: strippedPart,
        serverToolName: toolPart,
        entry,
        stripped: true,
        cleaned: false,
        savedToolParts: meta?.savedPartsByKey.get(strippedKey),
      };
    }
  }

  const cleanKey = meta?.bySavedPart.get(toolPart);
  if (cleanKey != null && isValid(catalog[cleanKey])) {
    const entry = catalog[cleanKey];
    const cleanPart = cleanKey.endsWith(suffix) ? cleanKey.slice(0, -suffix.length) : cleanKey;
    return {
      key: cleanKey,
      toolName: cleanPart,
      serverToolName: entry.serverToolName ?? cleanPart,
      entry,
      stripped: false,
      cleaned: true,
      savedToolParts: meta?.savedPartsByKey.get(cleanKey),
    };
  }

  return undefined;
}

/** Returns any saved original/stripped tool parts associated with a clean catalog key. */
export function getMCPCatalogSavedParts(
  catalog: object | null | undefined,
  key: string,
): readonly string[] | undefined {
  return catalog ? catalogMeta.get(catalog)?.savedPartsByKey.get(key) : undefined;
}

/** Resolves the model-facing name/key and server-side saved/grant aliases for a matched MCP tool. */
export function getMCPCatalogToolBinding(
  match: Pick<ResolvedMCPCatalogTool, 'key' | 'toolName' | 'cleaned' | 'savedToolParts'>,
  requestedKey: string,
  requestedToolName: string,
  serverName: string,
): {
  toolName: string;
  key: string;
  savedAliases?: string[];
  grantAliases?: string[];
} {
  const keySuffix = `${Constants.mcp_delimiter}${normalizeServerName(serverName)}`;
  const emitToolName = match.cleaned ? match.toolName : requestedToolName;
  const emitKey = match.cleaned ? match.key : requestedKey;
  const normalizedEmitKey = `${emitToolName}${keySuffix}`;
  const aliases =
    match.cleaned || match.savedToolParts?.length
      ? [
          ...new Set([
            ...(match.cleaned ? [requestedKey] : []),
            ...(match.savedToolParts ?? []).map((part) => `${part}${keySuffix}`),
          ]),
        ].filter((k) => k !== emitKey && k !== normalizedEmitKey)
      : [];
  const grantAliases = match.savedToolParts?.length
    ? [...new Set([requestedToolName, ...match.savedToolParts])]
    : undefined;
  return {
    toolName: emitToolName,
    key: emitKey,
    ...(aliases.length > 0 && { savedAliases: aliases }),
    ...(grantAliases && { grantAliases }),
  };
}

/** Resolves the safe stub tool name and optional refusal reason for an unavailable MCP tool. */
export function resolveMCPUnavailableTool(
  catalog: Record<string, unknown> | null | undefined,
  toolKey: string,
  toolName: string,
  serverName: string,
  serverConfig: ParsedServerConfig | undefined,
  customUserVars: Record<string, string> | undefined,
): { stubToolName: string; refusal?: string } {
  const refusal = getMCPCatalogRefusal(catalog, toolKey, serverName);
  const stubToolName = cleanMCPToolName(toolName, serverConfig, customUserVars, serverName);
  return refusal ? { stubToolName, refusal } : { stubToolName };
}

/** Formats the user-facing error when none of an agent's selected MCP tools are available. */
export function formatExpectedMCPToolsUnavailableMessage(
  agentName?: string | null,
  reasons?: readonly string[],
): string {
  const subject = agentName ? `Agent "${agentName}"` : 'The agent';
  const detail =
    Array.isArray(reasons) && reasons.length > 0
      ? reasons.join(' ')
      : 'Verify that the MCP server is connected and this agent can access its selected tools, then try again.';
  return `${subject} is configured to use MCP tools, but none are available. ${detail}`;
}

/** Resolves an MCP tool for execution, handling refusal, negative cache, and reconnect in TS. */
export async function resolveMCPToolForExecution(params: {
  availableTools: LCAvailableTools | null | undefined;
  toolKey: string;
  toolName: string;
  serverName: string;
  serverConfig: ParsedServerConfig | undefined;
  customUserVars: Record<string, string> | undefined;
  isNegativelyCached: () => boolean;
  markNegativelyCached: () => void;
  reconnect: () => Promise<LCAvailableTools | null | undefined>;
  onAvailableTools?: (tools: LCAvailableTools) => void;
}): Promise<
  | {
      status: 'resolved';
      match: ResolvedMCPCatalogTool<LCFunctionTool>;
      binding: ReturnType<typeof getMCPCatalogToolBinding>;
    }
  | {
      status: 'unavailable';
      stubToolName: string;
      refusal?: string;
      logLevel: 'debug' | 'warn';
      logMessage: string;
    }
> {
  const {
    toolKey,
    toolName,
    serverName,
    serverConfig,
    customUserVars,
    isNegativelyCached,
    markNegativelyCached,
    reconnect,
    onAvailableTools,
  } = params;
  let catalogTools = params.availableTools;
  let match = resolveMCPCatalogTool(catalogTools, toolKey, serverName);
  if (!match) {
    const unavailable = resolveMCPUnavailableTool(
      catalogTools,
      toolKey,
      toolName,
      serverName,
      serverConfig,
      customUserVars,
    );
    if (unavailable.refusal) {
      return {
        status: 'unavailable',
        stubToolName: unavailable.stubToolName,
        refusal: unavailable.refusal,
        logLevel: 'warn',
        logMessage: `[MCP][${serverName}] ${unavailable.refusal}`,
      };
    }
    if (isNegativelyCached()) {
      return {
        status: 'unavailable',
        stubToolName: unavailable.stubToolName,
        logLevel: 'debug',
        logMessage: '[MCP] Tool is in negative cache; returning unavailable stub',
      };
    }
    logger.warn('[MCP] Requested tool not found in available tools; reinitializing server');
    const reconnected = await reconnect();
    if (reconnected) {
      onAvailableTools?.(reconnected);
      catalogTools = reconnected;
    }
    match = resolveMCPCatalogTool(catalogTools, toolKey, serverName);
    if (!match) markNegativelyCached();
  }
  if (!match) {
    const { stubToolName, refusal } = resolveMCPUnavailableTool(
      catalogTools,
      toolKey,
      toolName,
      serverName,
      serverConfig,
      customUserVars,
    );
    return {
      status: 'unavailable',
      stubToolName,
      ...(refusal && { refusal }),
      logLevel: 'warn',
      logMessage: refusal
        ? `[MCP][${serverName}] ${refusal}`
        : `[MCP][${serverName}][${stubToolName}] Tool definition not found, returning unavailable stub.`,
    };
  }
  return {
    status: 'resolved',
    match,
    binding: getMCPCatalogToolBinding(match, toolKey, toolName, serverName),
  };
}

/** Returns the refusal reason for a selected tool left out during cleaning, without secret values. */
export function getMCPCatalogRefusal(
  catalog: Record<string, unknown> | null | undefined,
  toolKey: string,
  serverName: string,
  serverCandidates?: readonly string[],
): string | undefined {
  if (!catalog) return undefined;
  const refusals = catalogMeta.get(catalog)?.refusals;
  if (!refusals || refusals.size === 0) return undefined;
  if (isMCPAllPlaceholder(toolKey)) {
    if (Object.keys(catalog).length > 0) return undefined;
    return [...new Set(refusals.values())].join(' ');
  }
  const keyServerName = normalizeServerName(serverName);
  const candidates = serverCandidates?.length
    ? [...new Set([...serverCandidates, serverName, keyServerName])]
    : [serverName, keyServerName];
  const [toolPart] = splitMCPToolKey(toolKey, candidates);
  return refusals.get(toolPart) ?? refusals.get(stripServerNamePrefix(toolPart, keyServerName));
}

/** Converts an MCP tools/list response into LibreChat's server-qualified catalog format. */
export function formatMCPServerTools(
  serverName: string,
  tools: MCPToolInput[],
  toolFilter?: ToolFilter,
): LCAvailableTools {
  const serverTools: LCAvailableTools = {};
  const allowedTools = toolFilter
    ? tools.filter((tool) => isToolAllowed(getFilterToolName(tool), toolFilter))
    : tools;
  const keyServerName = normalizeServerName(serverName);
  const keyToolNames = stripServerNamePrefixes(
    allowedTools.map((tool) => tool.name),
    keyServerName,
  );
  const bySavedPart = new Map<string, string | null>();
  const savedPartsByKey = new Map<string, string[]>();
  const recordSavedPart = (savedPart: string, currentKey: string) => {
    const existing = bySavedPart.get(savedPart);
    if (existing === undefined) bySavedPart.set(savedPart, currentKey);
    else if (existing !== currentKey) bySavedPart.set(savedPart, null);
  };
  const exactToolNames = new Set<string>();
  const cleanedEntries: Array<{ currentKey: string; rawName: string; strippedRaw: string }> = [];
  for (const tool of allowedTools) {
    if (isToolHiddenFromModel(tool)) {
      continue;
    }
    const keyToolName = keyToolNames.get(tool.name) ?? tool.name;
    const name = `${keyToolName}${Constants.mcp_delimiter}${keyServerName}`;
    const entry: LCFunctionTool = {
      type: 'function',
      ['function']: {
        name,
        description: tool.description ?? '',
        parameters: tool.inputSchema
          ? (normalizeJsonSchema(resolveJsonSchemaRefs(tool.inputSchema)) as JsonSchemaType)
          : ({ type: 'object', properties: {} } as JsonSchemaType),
      },
    };
    if (keyToolName !== tool.name) {
      entry.serverToolName = tool.name;
    }
    serverTools[name] = entry;
    const rawName = getFilterToolName(tool);
    exactToolNames.add(tool.name);
    exactToolNames.add(rawName);
    if (rawName !== tool.name) {
      cleanedEntries.push({
        currentKey: name,
        rawName,
        strippedRaw: stripServerNamePrefix(rawName, keyServerName),
      });
    }
  }
  /** Reserve exact original names before adding stripped aliases so a sibling keeps its own key. */
  for (const { currentKey, rawName } of cleanedEntries) {
    recordSavedPart(rawName, currentKey);
    savedPartsByKey.set(currentKey, [rawName]);
  }
  for (const { currentKey, rawName, strippedRaw } of cleanedEntries) {
    if (strippedRaw === rawName || exactToolNames.has(strippedRaw)) continue;
    recordSavedPart(strippedRaw, currentKey);
    savedPartsByKey.get(currentKey)?.push(strippedRaw);
  }
  const sourceRefusals = getToolListRefusals(tools);
  const refusals = new Map<string, string>();
  if (sourceRefusals) {
    const strippedOwners = new Map<string, string | null>();
    for (const [refusedName, reason] of sourceRefusals) {
      refusals.set(refusedName, reason);
      const stripped = stripServerNamePrefix(refusedName, keyServerName);
      if (stripped !== refusedName) {
        const prev = strippedOwners.get(stripped);
        strippedOwners.set(stripped, prev === undefined || prev === reason ? reason : null);
      }
    }
    for (const [stripped, reason] of strippedOwners) {
      if (reason != null && !refusals.has(stripped)) refusals.set(stripped, reason);
    }
  }
  if (bySavedPart.size > 0 || refusals.size > 0) {
    catalogMeta.set(serverTools, { bySavedPart, savedPartsByKey, refusals });
  }
  return serverTools;
}

interface AppServerBoundary {
  serverName: string;
  suffix: string;
}

export function createMCPToolCacheService(deps: MCPToolCacheDeps): MCPToolCacheService {
  const {
    getCachedTools,
    updateCachedGlobalTools,
    setCachedTools,
    setCachedToolsIfCurrent,
    getCachedAppServerTools,
    setCachedAppServerTools,
    getServerConfig,
    getAllServerConfigs,
    isAppServerConfig,
  } = deps;

  async function writeCachedTools(
    tools: LCAvailableTools,
    options?: { userId?: string; serverName?: string; configGeneration?: string },
  ): Promise<void> {
    const success = options ? await setCachedTools(tools, options) : await setCachedTools(tools);
    if (success === false) {
      throw new Error('Tool cache rejected the write');
    }
  }

  async function isAppSharedConfig(
    serverName: string,
    config: ParsedServerConfig | undefined,
  ): Promise<boolean> {
    if (!config || !canUseAppConnection(config)) {
      return false;
    }
    if (isAppServerConfig) {
      return isAppServerConfig(serverName, config);
    }
    if (!getAllServerConfigs) {
      return true;
    }
    try {
      const appConfigs = await getAllServerConfigs();
      return appConfigs[serverName] != null;
    } catch {
      logger.debug('[MCP Cache] Could not verify app ownership; using user scope');
      return false;
    }
  }

  async function resolveCacheConfig(
    userId: string | undefined,
    serverName: string,
    serverConfig?: ParsedServerConfig,
  ): Promise<ParsedServerConfig | undefined> {
    if (serverConfig) {
      return serverConfig;
    }
    try {
      return await getServerConfig(serverName, userId);
    } catch (error) {
      logger.debug(
        `[MCP Cache] Could not resolve config for ${serverName} (user: ${userId}), preserving legacy cache scope:`,
        error,
      );
      return undefined;
    }
  }

  function buildAppServerBoundaries(serverNames: readonly string[]): AppServerBoundary[] {
    const names = Array.from(new Set(serverNames));
    const boundaryOwners = new Map<string, string>();
    for (const rawName of names) {
      if (normalizeServerName(rawName) !== rawName) {
        boundaryOwners.set(`${Constants.mcp_delimiter}${rawName}`, rawName);
      }
    }
    for (const [normalizedName, rawName] of buildServerNameAliases(names)) {
      boundaryOwners.set(`${Constants.mcp_delimiter}${normalizedName}`, rawName);
    }

    return Array.from(boundaryOwners, ([suffix, rawName]) => ({
      serverName: rawName,
      suffix,
    })).sort((left, right) => right.suffix.length - left.suffix.length);
  }

  async function getAppServerNames(): Promise<string[]> {
    if (!getAllServerConfigs) {
      return [];
    }
    return Object.entries(await getAllServerConfigs())
      .filter(([, config]) => canUseAppConnection(config))
      .map(([name]) => name);
  }

  async function getAppServerBoundaries(serverName: string): Promise<AppServerBoundary[]> {
    const names = await getAppServerNames();
    if (!names.includes(serverName)) {
      names.push(serverName);
    }
    return buildAppServerBoundaries(names);
  }

  function resolveToolServerName(
    toolName: string,
    boundaries: readonly AppServerBoundary[],
  ): string | null {
    for (const boundary of boundaries) {
      if (toolName.endsWith(boundary.suffix)) {
        return boundary.serverName;
      }
    }
    return null;
  }

  function getAppServerSlice(
    tools: LCAvailableTools,
    serverName: string,
    boundaries: readonly AppServerBoundary[],
  ): LCAvailableTools {
    return Object.fromEntries(
      Object.entries(tools).filter(
        ([name]) => resolveToolServerName(name, boundaries) === serverName,
      ),
    );
  }

  async function updateMCPServerTools(params: {
    userId?: string;
    serverName: string;
    tools: MCPToolInput[] | null;
    serverConfig?: ParsedServerConfig;
    publicationGeneration?: string;
    publicationRevision?: string;
    capabilityProfile?: MCPClientCapabilityProfile;
  }): Promise<LCAvailableTools | null> {
    const { userId, serverName, tools, serverConfig, publicationGeneration, publicationRevision } =
      params;
    const capabilityProfile = params.capabilityProfile ?? STANDARD_MCP_CAPABILITY_PROFILE;
    try {
      if (tools == null) {
        logger.debug('[MCP Cache] No tools to update');
        return {};
      }
      const resolvedConfig = await resolveCacheConfig(userId, serverName, serverConfig);
      /** Cache keys are model-facing and must match runtime tool instance names. */
      const serverTools = formatMCPServerTools(serverName, tools, resolvedConfig?.toolFilter);
      const configGeneration = resolvedConfig
        ? getMCPToolCatalogGeneration(resolvedConfig, capabilityProfile)
        : undefined;
      if (resolvedConfig && requiresEphemeralUserConnection(resolvedConfig)) {
        logger.debug(`[MCP Cache] Built ${tools.length} request-scoped tool(s) without caching`);
        return serverTools;
      }

      if (
        userId &&
        (capabilityProfile !== STANDARD_MCP_CAPABILITY_PROFILE ||
          !(await isAppSharedConfig(serverName, resolvedConfig)))
      ) {
        if (setCachedToolsIfCurrent) {
          if (!publicationGeneration || !configGeneration) {
            logger.debug('[MCP Cache] Skipped unfenced or unaddressed tool publication');
            return null;
          }
          const current = await setCachedToolsIfCurrent(serverTools, {
            userId,
            serverName,
            configGeneration,
            publicationGeneration,
          });
          if (!current) {
            logger.debug('[MCP Cache] Ignored stale tool publication');
            return null;
          }
        } else {
          await writeCachedTools(serverTools, { userId, serverName, configGeneration });
        }
      } else {
        const appConfigGeneration =
          userId == null
            ? (publicationGeneration ?? configGeneration)
            : (configGeneration ?? publicationGeneration);
        /** Only the shared catalog write needs ordering. These tools were just read from the
         * server, so the caller should still serve them; discarding a correct tool list because
         * its write could not be ordered is what makes a cache failure look to the user like a
         * server with no tools at all (#14857). A superseded write is different — another
         * replica holds something newer — and still discards below. */
        if (!publicationRevision) {
          logger.warn(
            `[MCP Cache] Serving ${tools.length} unpublished tools for ${serverName}: this snapshot reserved no revision, so every request re-fetches them`,
          );
          return serverTools;
        }
        const replaced = await replaceAppServerTools({
          serverName,
          serverTools,
          publicationGeneration: appConfigGeneration,
          publicationRevision,
        });
        if (!replaced) {
          return null;
        }
      }
      logger.debug(`[MCP Cache] Updated ${tools.length} server tool(s)`);
      return serverTools;
    } catch (error) {
      logger.error('[MCP Cache] Failed to update server tools');
      throw error;
    }
  }

  async function mergeAppTools(
    appTools: LCAvailableTools,
    staticTools: LCAvailableTools,
  ): Promise<void> {
    try {
      const count = Object.keys(appTools).length;
      const appConfigs = getAllServerConfigs
        ? Object.entries(await getAllServerConfigs()).filter(([, config]) =>
            canUseAppConnection(config),
          )
        : [];
      const boundaries = buildAppServerBoundaries(appConfigs.map(([serverName]) => serverName));
      await syncStaticTools(staticTools);
      await Promise.all(
        appConfigs
          .filter(([, config]) => config.toolFunctions != null)
          .map(async ([serverName, config]) => {
            const serverTools = getAppServerSlice(appTools, serverName, boundaries);
            const configGeneration = getMCPToolCatalogGeneration(
              config,
              STANDARD_MCP_CAPABILITY_PROFILE,
            );
            await setCachedAppServerTools(serverName, configGeneration, serverTools);
          }),
      );
      logger.debug(`Synchronized ${count} app-level MCP tools`);
    } catch (error) {
      logger.error('Failed to merge app-level tools:', error);
      throw error;
    }
  }

  async function syncStaticTools(staticTools: LCAvailableTools): Promise<void> {
    await updateCachedGlobalTools?.(() => staticTools);
  }

  /**
   * Replaces one server's configuration-addressed app-level snapshot. Old and new replicas may
   * publish concurrently without overwriting each other; readers select the current config key.
   */
  async function replaceAppServerTools(params: {
    serverName: string;
    serverTools: LCAvailableTools;
    publicationGeneration?: string;
    publicationRevision?: string;
  }): Promise<boolean> {
    const { serverName, serverTools, publicationGeneration, publicationRevision } = params;
    try {
      const boundaries = await getAppServerBoundaries(serverName);
      for (const name of Object.keys(serverTools)) {
        const owner = resolveToolServerName(name, boundaries);
        if (owner && owner !== serverName) {
          throw new Error(`Tool ${name} belongs to app server ${owner}, not ${serverName}`);
        }
      }
      let configGeneration = publicationGeneration;
      if (!configGeneration) {
        const config = await resolveCacheConfig(undefined, serverName);
        configGeneration = config
          ? getMCPToolCatalogGeneration(config, STANDARD_MCP_CAPABILITY_PROFILE)
          : undefined;
      }
      /** Discarding a publication is warned, not debugged: #14857 was invisible for a release
       * because the only trace of a dropped app catalog was a debug line no deployment runs.
       * A drop here means this server's tools are missing for every agent that needs them. */
      if (!configGeneration) {
        logger.warn(
          `[MCP Cache] Skipped unaddressed app-level publication for ${serverName}; its tools stay unavailable to agents`,
        );
        return false;
      }
      /** Ordering is reserved before the `tools/list` that produced these tools and travels with
       * the snapshot, so a publisher that lost it fetched at an unknown time and cannot be
       * ordered against concurrent replicas. Allocating one here instead would let a slow fetch
       * of an old catalog outrank a newer one that reserved after it started. */
      if (!publicationRevision) {
        logger.warn(
          `[MCP Cache] Skipped unordered app-level publication for ${serverName}: its snapshot carried no reserved revision, so its tools stay unavailable to agents`,
        );
        return false;
      }
      const replaced = await setCachedAppServerTools(
        serverName,
        configGeneration,
        serverTools,
        publicationRevision,
      );
      /** Expected whenever replicas publish concurrently: the winner already holds newer tools. */
      if (replaced === false) {
        logger.debug(
          `[MCP Cache] Ignored superseded app-level tools for ${serverName} at revision ${publicationRevision}`,
        );
        return false;
      }
      logger.debug(
        `[MCP Cache] Replaced app-level tools for ${serverName} with ${Object.keys(serverTools).length} tool(s)`,
      );
      return true;
    } catch (error) {
      logger.error(`[MCP Cache] Failed to replace app-level tools for ${serverName}:`, error);
      throw error;
    }
  }

  async function cacheMCPServerTools(params: {
    userId: string;
    serverName: string;
    serverTools: LCAvailableTools;
    serverConfig?: ParsedServerConfig;
    publicationGeneration?: string;
    publicationRevision?: string;
    capabilityProfile?: MCPClientCapabilityProfile;
  }): Promise<void> {
    const {
      userId,
      serverName,
      serverTools,
      serverConfig,
      publicationGeneration,
      publicationRevision,
      capabilityProfile = STANDARD_MCP_CAPABILITY_PROFILE,
    } = params;
    try {
      const count = Object.keys(serverTools).length;
      const resolvedConfig = await resolveCacheConfig(userId, serverName, serverConfig);
      const configGeneration = resolvedConfig
        ? getMCPToolCatalogGeneration(resolvedConfig, capabilityProfile)
        : undefined;
      if (resolvedConfig && requiresEphemeralUserConnection(resolvedConfig)) {
        logger.debug(`[MCP Cache] Skipped caching ${count} request-scoped tool(s)`);
        return;
      }
      if (
        capabilityProfile === STANDARD_MCP_CAPABILITY_PROFILE &&
        (await isAppSharedConfig(serverName, resolvedConfig))
      ) {
        const appConfigGeneration =
          userId == null
            ? (publicationGeneration ?? configGeneration)
            : (configGeneration ?? publicationGeneration);
        const replaced = await replaceAppServerTools({
          serverName,
          serverTools,
          publicationGeneration: appConfigGeneration,
          publicationRevision,
        });
        if (!replaced) {
          return;
        }
        logger.debug('[MCP Cache] Refreshed app-level server tools');
        return;
      }
      if (setCachedToolsIfCurrent) {
        if (!publicationGeneration || !configGeneration) {
          logger.debug('[MCP Cache] Skipped unfenced or unaddressed discovered tools');
          return;
        }
        const current = await setCachedToolsIfCurrent(serverTools, {
          userId,
          serverName,
          configGeneration,
          publicationGeneration,
        });
        if (!current) {
          logger.debug('[MCP Cache] Ignored stale discovered tools');
          return;
        }
      } else {
        await writeCachedTools(serverTools, { userId, serverName, configGeneration });
      }
      logger.debug(`[MCP Cache] Cached ${count} server tool(s)`);
    } catch (error) {
      logger.error('[MCP Cache] Failed to cache server tools');
      throw error;
    }
  }

  /**
   * Heals cache entries written before keys embedded the normalized server
   * name. The definitions-only loader treats the returned map as
   * authoritative — a per-key miss does NOT trigger a reconnect the way the
   * instance path does — so a stale raw-keyed entry would make the server's
   * tools vanish for up to the cache TTL after rollout. Rewriting at read
   * time covers every consumer without a coordinated invalidation; safe
   * server names (the common case) return the map untouched.
   */
  function normalizeCachedToolKeys(
    tools: LCAvailableTools | null,
    serverName: string,
  ): LCAvailableTools | null {
    if (!tools) {
      return tools;
    }
    const normalized = normalizeServerName(serverName);
    if (normalized === serverName) {
      return tools;
    }
    const legacySuffix = `${Constants.mcp_delimiter}${serverName}`;
    let changed = false;
    const next: LCAvailableTools = {};
    for (const [key, entry] of Object.entries(tools)) {
      if (!key.endsWith(legacySuffix)) {
        next[key] = entry;
        continue;
      }
      const rebuiltKey = `${key.slice(0, key.length - serverName.length)}${normalized}`;
      next[rebuiltKey] = {
        ...entry,
        ['function']: { ...entry['function'], name: rebuiltKey },
      };
      changed = true;
    }
    if (changed) {
      const meta = catalogMeta.get(tools);
      if (meta) catalogMeta.set(next, meta);
      return next;
    }
    return tools;
  }

  async function getMCPServerTools(
    userId: string,
    serverName: string,
    serverConfig?: ParsedServerConfig,
    capabilityProfile: MCPClientCapabilityProfile = STANDARD_MCP_CAPABILITY_PROFILE,
  ): Promise<LCAvailableTools | null> {
    const resolvedConfig = await resolveCacheConfig(userId, serverName, serverConfig);
    if (resolvedConfig && requiresEphemeralUserConnection(resolvedConfig)) {
      return null;
    }
    try {
      if (
        capabilityProfile === STANDARD_MCP_CAPABILITY_PROFILE &&
        (await isAppSharedConfig(serverName, resolvedConfig))
      ) {
        if (!resolvedConfig) {
          return null;
        }
        const configGeneration = getMCPToolCatalogGeneration(resolvedConfig, capabilityProfile);
        const serverTools = await getCachedAppServerTools(serverName, configGeneration);
        if (serverTools == null) {
          return null;
        }
        return normalizeCachedToolKeys(serverTools, serverName);
      }
      const configGeneration = resolvedConfig
        ? getMCPToolCatalogGeneration(resolvedConfig, capabilityProfile)
        : undefined;
      const cached =
        (await getCachedTools({
          userId,
          serverName,
          configGeneration,
          allowLegacyMigration: false,
        })) ?? null;
      if (!cached) {
        return null;
      }
      return normalizeCachedToolKeys(cached, serverName);
    } catch {
      logger.error('[MCP Cache] Error fetching cached server tools');
      return null;
    }
  }

  return {
    updateMCPServerTools,
    syncStaticTools,
    mergeAppTools,
    replaceAppServerTools,
    cacheMCPServerTools,
    getMCPServerTools,
  };
}

import { logger } from '@librechat/data-schemas';
import { GitHubCompareToolName } from '@librechat/agents';
import type { TPlugin } from 'librechat-data-provider';
import { GEMINI_IMAGE_GEN_TOOL, IMAGE_GEN_OAI_TOOL, toolkitParent } from '~/tools/toolkits/mapping';
import { ASK_USER_QUESTION_TOOL_NAME } from '~/agents/hitl/askUserQuestionTool';
import { SEND_MESSAGE, START_SESSION } from '~/agents/sessions/contract';
import { isToolModuleFile } from './discovery';
import { getToolkitKey } from './format';

export interface AdminToolFilterConfig {
  filteredTools?: readonly string[] | null;
  includedTools?: readonly string[] | null;
}

const STRUCTURED_TOOL_FILES: Readonly<Record<string, string>> = {
  'AzureAISearch.js': 'azure-ai-search',
  'FluxAPI.js': 'flux',
  'GoogleSearch.js': 'google',
  'OpenWeather.js': 'open_weather',
  'StableDiffusion.js': 'stable-diffusion',
  'TavilySearchResults.js': 'tavily_search_results_json',
  'TraversaalSearch.js': 'traversaal_search',
  'Wolfram.js': 'wolfram',
};

const TOOL_FILE_BY_KEY: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(STRUCTURED_TOOL_FILES).map(([file, key]) => [key, file]),
);

/** Exact built-in manifest/catalog tool keys governed by `filteredTools` / `includedTools`. */
const GOVERNED_TOOLS: ReadonlySet<string> = new Set([
  ...Object.values(STRUCTURED_TOOL_FILES),
  'calculator',
  ASK_USER_QUESTION_TOOL_NAME,
  IMAGE_GEN_OAI_TOOL,
  GEMINI_IMAGE_GEN_TOOL,
  GitHubCompareToolName,
  SEND_MESSAGE,
  START_SESSION,
]);

const own = <T>(record: Readonly<Record<string, T>>, key: string): T | undefined =>
  Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;

const hasEntries = (list?: readonly string[] | null): list is readonly string[] =>
  Array.isArray(list) && list.length > 0;

export function resolveAdminToolKey(toolName: string): string {
  return own(toolkitParent, toolName) ?? own(STRUCTURED_TOOL_FILES, toolName) ?? toolName;
}

export function isGovernedAdminTool(toolName: string): boolean {
  return GOVERNED_TOOLS.has(resolveAdminToolKey(toolName));
}

/** Shared catalog rule: non-empty `includedTools` wins over `filteredTools`; toolkits cover children. */
export function isAdminCatalogToolAllowed(
  toolName: string,
  config?: AdminToolFilterConfig | null,
  extraAliases?: readonly string[],
): boolean {
  const hasIncluded = hasEntries(config?.includedTools);
  const hasFiltered = hasEntries(config?.filteredTools);
  if (!hasIncluded && !hasFiltered) {
    return true;
  }
  const canonical = resolveAdminToolKey(toolName);
  const fileAlias = own(TOOL_FILE_BY_KEY, canonical);
  const names = new Set<string>([canonical]);
  if (fileAlias != null) names.add(fileAlias);
  for (const alias of extraAliases ?? []) {
    if (alias) {
      names.add(resolveAdminToolKey(alias));
      names.add(alias);
    }
  }
  return hasIncluded
    ? config!.includedTools!.some((entry) => names.has(entry))
    : !config!.filteredTools!.some((entry) => names.has(entry));
}

/**
 * Reject blocked filenames before loading any module. An allowlist can also name
 * the tool inside a file, so check that list only after discovering its name.
 */
export function createCatalogFilter(
  config: AdminToolFilterConfig,
  toolkits: TPlugin[],
): {
  load: (file: string) => boolean;
  allows: (toolName: string, file?: string) => boolean;
} {
  const included = hasEntries(config.includedTools);
  if (included && hasEntries(config.filteredTools)) {
    logger.warn(
      'Both `includedTools` and `filteredTools` are defined; `filteredTools` will be ignored.',
    );
  }
  return {
    load: (file: string) =>
      isToolModuleFile(file) && (included || !config.filteredTools?.includes(file)),
    allows: (toolName: string, file?: string) => {
      const alias = file ?? getToolkitKey({ toolkits, toolName });
      return isAdminCatalogToolAllowed(toolName, config, alias ? [alias] : undefined);
    },
  };
}

/** Runtime decision: leaves non-governed tools (MCP, actions, code, search, memory, skills) untouched. */
export function isAdminToolAllowed(
  toolName: string,
  config?: AdminToolFilterConfig | null,
): boolean {
  return !isGovernedAdminTool(toolName) || isAdminCatalogToolAllowed(toolName, config);
}

/** A non-empty list can still leave every built-in available. */
export function hidesAnyAdminTool(config?: AdminToolFilterConfig | null): boolean {
  if (!hasEntries(config?.includedTools) && !hasEntries(config?.filteredTools)) return false;
  for (const name of GOVERNED_TOOLS) {
    if (!isAdminCatalogToolAllowed(name, config)) return true;
  }
  return false;
}

/** Only a stored version or duplicate source can supply these missing catalog keys. */
export function hiddenSavedTools(
  tools: readonly string[] | undefined,
  config?: AdminToolFilterConfig,
): ReadonlySet<string> | undefined {
  if (
    !tools?.length ||
    (!hasEntries(config?.includedTools) && !hasEntries(config?.filteredTools))
  ) {
    return undefined;
  }
  return new Set(tools.filter((name) => !isAdminToolAllowed(name, config)));
}

const MAX_LOGGED_FILTER_KEYS = 1000;
const loggedFilterWarnings = new Set<string>();

export function resetAdminToolFilterLogCache(): void {
  loggedFilterWarnings.clear();
}

/** Emits one clear warning per `(agentId, active filter, blocked tools)` to avoid per-message spam. */
export function logAdminFilteredTools({
  agentId,
  blocked,
  config,
}: {
  agentId?: string;
  blocked: readonly string[];
  config?: AdminToolFilterConfig | null;
}): void {
  if (blocked.length === 0) return;
  const uniqueBlocked = [...new Set(blocked)].sort();
  const hasIncluded = hasEntries(config?.includedTools);
  const active = hasIncluded ? config!.includedTools! : (config?.filteredTools ?? []);
  const scopeId = agentId || 'unknown';
  const key = `${scopeId}|${hasIncluded ? 'included' : 'filtered'}:${[...new Set(active)].sort().join(',')}|${uniqueBlocked.join(',')}`;
  if (loggedFilterWarnings.has(key)) return;
  if (loggedFilterWarnings.size >= MAX_LOGGED_FILTER_KEYS) {
    loggedFilterWarnings.delete(loggedFilterWarnings.values().next().value!);
  }
  loggedFilterWarnings.add(key);
  logger.warn(
    `[ToolFilter] Skipping admin-filtered tool(s) for agent ${scopeId}: ${uniqueBlocked.join(', ')} (${hasIncluded ? 'not in includedTools' : 'listed in filteredTools'})`,
  );
}

/** Filters admin-hidden tools out of `tools` and logs once when `agentId` is given. */
export function filterAdminTools(
  tools: readonly string[] | null | undefined,
  config?: AdminToolFilterConfig | null,
  agentId?: string,
): { allowed: string[]; blocked: string[] } {
  if (!tools?.length) return { allowed: [], blocked: [] };
  if (!hasEntries(config?.includedTools) && !hasEntries(config?.filteredTools)) {
    return { allowed: [...tools], blocked: [] };
  }
  const allowed: string[] = [];
  const blocked: string[] = [];
  for (const tool of tools) {
    (isAdminToolAllowed(tool, config) ? allowed : blocked).push(tool);
  }
  if (agentId !== undefined && blocked.length > 0) {
    logAdminFilteredTools({ agentId, blocked, config });
  }
  return { allowed, blocked };
}

/** Filters execution-time tool requests and builds model-facing unavailable notices for blocked tools. */
export function filterAdminExecutionTools(
  tools: readonly string[] | null | undefined,
  config?: AdminToolFilterConfig | null,
  agentId?: string,
): { allowed: string[]; unavailable: Map<string, string> } {
  const { allowed, blocked } = filterAdminTools(tools, config, agentId ?? 'unknown');
  const unavailable = new Map<string, string>();
  for (const name of blocked) {
    unavailable.set(name, `Tool "${name}" is not available.`);
  }
  return { allowed, unavailable };
}

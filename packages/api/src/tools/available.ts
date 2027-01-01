import type { TCustomConfig, TPlugin } from 'librechat-data-provider';
import { checkPluginAuth, filterUniquePlugins, getToolkitKey } from './format';
import { filterGitHubComparePlugins } from './compare';
import { isAdminToolAllowed } from './filter';

export interface ListAvailableToolsParams {
  /** The tool manifest (`api/app/clients/tools/manifest.json`). */
  manifest: TPlugin[];
  /** The manifest entries that are toolkits, whose tools are defined under prefixed names. */
  toolkits: TPlugin[];
  /** The tool definitions the server loaded, by name (the tool cache). */
  toolDefinitions: Record<string, unknown> | null | undefined;
  /** The requester's `githubCompare` config: the compare tool is listed only when enabled. */
  githubCompare?: TCustomConfig['githubCompare'];
  filteredTools?: readonly string[] | null;
  includedTools?: readonly string[] | null;
}

/**
 * The manifest tools a server offers: each unique manifest entry the loaded definitions define,
 * by its own key or (a toolkit) through a tool under its prefix, marked `authenticated` when the
 * server holds every credential it needs. This is what `GET /api/agents/tools` lists.
 */
export function listAvailableTools({
  manifest,
  toolkits,
  toolDefinitions,
  githubCompare,
  filteredTools,
  includedTools,
}: ListAvailableToolsParams): TPlugin[] {
  const plugins: TPlugin[] = filterUniquePlugins(
    filterGitHubComparePlugins(manifest, githubCompare),
  );
  const definedKeys = toolDefinitions ? Object.keys(toolDefinitions) : null;
  const defined = definedKeys ? new Set(definedKeys) : null;
  const filterConfig = { filteredTools, includedTools };
  const tools: TPlugin[] = [];
  for (const plugin of plugins) {
    if (!isAdminToolAllowed(plugin.pluginKey, filterConfig)) {
      continue;
    }
    const isDefined = defined?.has(plugin.pluginKey) === true;
    const isToolkit =
      plugin.toolkit === true &&
      definedKeys != null &&
      definedKeys.some((key) => getToolkitKey({ toolkits, toolName: key }) === plugin.pluginKey);
    if (!isDefined && !isToolkit) {
      continue;
    }
    tools.push(checkPluginAuth(plugin) ? { ...plugin, authenticated: true } : plugin);
  }
  return tools;
}

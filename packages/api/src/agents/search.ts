import { Tools } from 'librechat-data-provider';
import type { TToolApprovalPolicy } from 'librechat-data-provider';
import { isToolBlockedByApprovalPolicy } from './hitl/policy';

/** What the rules call Google's reader for the addresses in a message. */
const URL_CONTEXT = 'url_context';

export function getToolName(tool: unknown): string | undefined {
  if (tool == null || typeof tool !== 'object') {
    return undefined;
  }
  const { name } = tool as { name?: unknown };
  return typeof name === 'string' ? name : undefined;
}

export function hasGoogleSearchTool(tool: unknown): boolean {
  if (tool == null || typeof tool !== 'object') {
    return false;
  }
  return 'googleSearch' in tool || 'googleSearchRetrieval' in tool;
}

/**
 * Whether a provider-built tool is that provider's own web search.
 *
 * Each provider spells it differently — OpenAI `{ type: 'web_search' }`, Anthropic
 * `{ type: 'web_search_20250305', name: 'web_search' }`, Google `{ googleSearch: {} }` —
 * and the tool is already built by the time it reaches here, so the shape is what
 * identifies it rather than the parameter that asked for it.
 */
export function isProviderWebSearchTool(tool: unknown): boolean {
  if (tool == null || typeof tool !== 'object') {
    return false;
  }
  if (hasGoogleSearchTool(tool)) {
    return true;
  }
  if (getToolName(tool) === Tools.web_search) {
    return true;
  }
  const { type } = tool as { type?: unknown };
  return typeof type === 'string' && type.startsWith(Tools.web_search);
}

/**
 * Removes OpenRouter's web-search plugin from a built LLM config.
 *
 * OpenRouter does not receive web search as a tool — `getOpenAIConfig` encodes it
 * as `modelKwargs.plugins: [{ id: 'web' }]` and pushes no tool at all — so the
 * provider-tool filter has nothing to strip on that path and the plugin would
 * still reach the provider for a role that was denied.
 */
export function stripWebSearchPlugin(llmConfig: { modelKwargs?: unknown }): number {
  const modelKwargs = llmConfig.modelKwargs as { plugins?: unknown } | undefined;
  if (modelKwargs == null || !Array.isArray(modelKwargs.plugins)) {
    return 0;
  }
  const plugins = modelKwargs.plugins as Array<{ id?: unknown }>;
  const remaining = plugins.filter((plugin) => !isWebSearchPlugin(plugin));
  const removed = plugins.length - remaining.length;
  if (removed === 0) {
    return 0;
  }
  if (remaining.length > 0) {
    modelKwargs.plugins = remaining;
  } else {
    delete modelKwargs.plugins;
  }
  return removed;
}

function isWebSearchPlugin(plugin: unknown): boolean {
  return (plugin as { id?: unknown } | null)?.id === 'web';
}

/**
 * Whether a built provider config turns native web search on, as a tool or as
 * OpenRouter's plugin.
 *
 * Read from the builder's output rather than from `model_parameters.web_search`:
 * the parameter is one of several inputs — an endpoint's `defaultParams`,
 * `customParams` defaults and `addParams` all reach the same switch, and
 * `addParams` is applied last — so the output is the only place every route
 * has already converged.
 */
export function hasProviderWebSearch(
  tools: unknown[] | undefined,
  llmConfig: Record<string, unknown>,
): boolean {
  if (tools?.some(isProviderWebSearchTool) === true) {
    return true;
  }
  const plugins = (llmConfig.modelKwargs as { plugins?: unknown } | undefined)?.plugins;
  return Array.isArray(plugins) && plugins.some(isWebSearchPlugin);
}

/** The name that the rules know a tool by which the provider runs itself. */
function getRuledName(tool: unknown): string | undefined {
  if (isProviderWebSearchTool(tool)) return Tools.web_search;
  return tool != null && typeof tool === 'object' && 'urlContext' in tool ? URL_CONTEXT : undefined;
}

/**
 * Takes the tools that the rules deny out of a built provider config. The provider runs them
 * without a call that the server sees, so this is where such a rule can hold. Returns how many.
 */
export function removeDeniedProviderTools(
  policy: TToolApprovalPolicy | undefined,
  options: { tools?: unknown[]; llmConfig?: object },
): number {
  const { tools, llmConfig } = options;
  const isDenied = (tool: unknown) => {
    const name = getRuledName(tool);
    return name != null && isToolBlockedByApprovalPolicy(policy, name);
  };
  const denied = tools?.filter(isDenied).length ?? 0;
  if (tools && denied > 0) options.tools = tools.filter((tool) => !isDenied(tool));
  if (llmConfig == null || !isToolBlockedByApprovalPolicy(policy, Tools.web_search)) return denied;
  return denied + stripWebSearchPlugin(llmConfig);
}

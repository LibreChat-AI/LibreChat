import { Constants, splitMCPToolKey, buildServerNameAliases } from 'librechat-data-provider';
import type { AgentMCPGrant } from '@librechat/data-schemas';
import type { AdminToolFilterConfig } from '~/tools/filter';
import type { AgentToolFilterDeps } from './attachable';
import { hiddenSavedTools } from '~/tools/filter';
import { retainAgentMCPGrants } from './grants';

export interface DuplicateMCPInput {
  tools: string[];
  mcpServerNames?: string[];
  mcpServerGrants?: AgentMCPGrant[];
}

export interface DuplicateMCPResult {
  tools: string[];
  mcpServerNames: string[];
  mcpServerGrants: AgentMCPGrant[];
}

/**
 * Authorize a copy independently of the source agent's tool and server grants. A tool whose server
 * the user reaches only through an agent is left out, the source agent included.
 */
export async function prepareDuplicateMCP<T extends DuplicateMCPInput>(
  data: T,
  source: Partial<DuplicateMCPInput>,
  deps: AgentToolFilterDeps,
  config?: AdminToolFilterConfig,
): Promise<T & DuplicateMCPResult> {
  const [availableTools, configServers] = await Promise.all([
    deps.getCachedTools().then((tools) => tools ?? {}),
    deps.resolveConfigServers(),
  ]);
  const names = new Set<string>();
  const grants = new Map<string, AgentMCPGrant>();
  const tools = await deps.filterAuthorizedTools({
    tools: data.tools,
    existingTools: data.tools,
    hiddenSavedTools: hiddenSavedTools(source.tools, config),
    copied: true,
    availableTools,
    configServers,
    resolvedServerNames: names,
    resolvedServerGrants: grants,
  });

  const prior = source.mcpServerNames ?? [];
  if (prior.length > 0 && names.size === 0) {
    /** During a registry outage the retained keys can still use normalized server names. */
    const aliases = buildServerNameAliases(prior);
    const candidates = [...prior, ...aliases.keys()];
    for (const tool of tools) {
      if (typeof tool !== 'string' || !tool.includes(Constants.mcp_delimiter)) continue;
      const [, key] = splitMCPToolKey(tool, candidates);
      if (!key) continue;
      const name = aliases.get(key) ?? key;
      if (prior.includes(name)) names.add(name);
    }
  }
  return {
    ...data,
    tools,
    mcpServerNames: [...names],
    mcpServerGrants: retainAgentMCPGrants(names, grants, source.mcpServerGrants ?? []),
  };
}

import { Constants } from '@librechat/agents';
import { logger } from '@librechat/data-schemas';
import { Tools, isActionTool } from 'librechat-data-provider';
import type { LCToolRegistry } from '@librechat/agents';
import type { AdminToolFilterConfig } from './filter';
import { filterAdminExecutionTools, isAdminToolAllowed } from './filter';
import { WORKTREE_LIFECYCLE_TOOLS } from '~/code/worktree-tools';
import { isFileAuthoringToolDefinition } from '~/agents/tools';

interface ExecutionTools {
  toolNames: readonly string[];
  toolRegistry?: LCToolRegistry;
  activeCodeExecutionToolNames?: ReadonlySet<string>;
  config?: AdminToolFilterConfig;
  agentId?: string;
  userId: string;
  codeExecutionEnabled: boolean;
  isPTC: boolean;
  canLoadPTC: boolean;
  unavailable: ReadonlyMap<string, string>;
}

/** Select the ordinary tools left after the batch has prepared its special tools. */
export function selectExecutionTools({
  toolNames,
  toolRegistry,
  activeCodeExecutionToolNames,
  config,
  agentId,
  userId,
  codeExecutionEnabled,
  isPTC,
  canLoadPTC,
  unavailable,
}: ExecutionTools): {
  actionToolNames: string[];
  regularToolNames: string[];
  getUnavailable: () => ReadonlyMap<string, string> | undefined;
} {
  const special = new Set<string>([
    Constants.TOOL_SEARCH,
    Constants.PROGRAMMATIC_TOOL_CALLING,
    Constants.BASH_PROGRAMMATIC_TOOL_CALLING,
    Constants.BASH_TOOL,
    Constants.SKILL_TOOL,
    Constants.READ_FILE,
    ...WORKTREE_LIFECYCLE_TOOLS,
  ]);
  if (toolRegistry) {
    for (const definition of toolRegistry.values()) {
      if (isFileAuthoringToolDefinition(definition)) special.add(definition.name);
    }
  }

  const { allowed, unavailable: hidden } = filterAdminExecutionTools(
    toolNames.filter((name) => !special.has(name)),
    config,
    agentId,
  );
  const direct = allowed.filter((name) => {
    if (name !== Tools.execute_code) return true;
    if (codeExecutionEnabled && toolRegistry?.has(name)) return true;
    logger.warn(
      `[loadToolsForExecution] Skipping unregistered or unauthorized ${name}. ` +
        `User: ${userId} | Agent: ${agentId ?? 'unknown'}`,
    );
    return false;
  });
  const programmatic = isPTC ? new Set(direct) : undefined;
  if (canLoadPTC && toolRegistry && programmatic) {
    for (const { name, allowed_callers } of toolRegistry.values()) {
      if (
        !special.has(name) &&
        allowed_callers?.includes('code_execution') &&
        (activeCodeExecutionToolNames == null || activeCodeExecutionToolNames.has(name)) &&
        isAdminToolAllowed(name, config)
      ) {
        programmatic.add(name);
      }
    }
  }

  const actionToolNames: string[] = [];
  const regularToolNames: string[] = [];
  for (const name of programmatic ?? direct) {
    (isActionTool(name) ? actionToolNames : regularToolNames).push(name);
  }

  return {
    actionToolNames,
    regularToolNames,
    // Preparation can still add refusals while the selected tools are loading.
    getUnavailable: () => {
      if (hidden.size) return new Map([...unavailable, ...hidden]);
      return unavailable.size ? unavailable : undefined;
    },
  };
}

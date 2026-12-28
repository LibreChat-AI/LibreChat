import type { HookCallback } from '@librechat/agents';

/**
 * A tool name plus its OTHER spelling (legacy for stripped instances, current for legacy-named
 * ones). Tools of actions have two as well.
 */
export interface MCPToolAlias {
  name: string;
  aliasName: string;
  /**
   * Set for the tool of an action: which of the two is its name today. The older one says little
   * about the server, so other actions can share it. `deny` and `ask` hold for both names, while a
   * permission or an option holds only for the name it was given to.
   */
  present?: string;
}

/**
 * Every spelling the runtime can present for one tool: the name itself plus the other MCP
 * key spelling of any alias pair it belongs to. Only exact alias pairs are followed, so a
 * different tool with a similar name is never included.
 */
export function getEquivalentToolNames(
  toolName: string,
  aliases: readonly MCPToolAlias[] = [],
): string[] {
  const names = new Set([toolName]);
  for (const { name, aliasName } of aliases) {
    if (name === toolName) {
      names.add(aliasName);
    } else if (aliasName === toolName) {
      names.add(name);
    }
  }
  return [...names];
}

/** How the hooks of a run know its tools. */
export interface ToolNames {
  /** The name that a hook is told. */
  present: (name: string) => string;
  /** Every name that the matcher of a hook may use for the tool. */
  all: (name: string) => string[];
}

/** Reads `aliases` at each call, because a subagent that starts later adds to them. */
export function createToolNames(aliases: readonly MCPToolAlias[]): ToolNames {
  return {
    present: (name) => {
      const found = new Set<string>();
      for (const alias of aliases) {
        if (alias.name === name && alias.present != null) found.add(alias.present);
      }
      /** Two agents can use one older name for two servers. Then neither present name is certain. */
      return found.size === 1 ? [...found][0] : name;
    },
    all: (name) => getEquivalentToolNames(name, aliases),
  };
}

/** Tells `hook` the present name of the tool. */
export function withPresentName(
  hook: HookCallback<'PreToolUse'>,
  names: ToolNames,
): HookCallback<'PreToolUse'> {
  return (input, signal) => {
    const toolName = names.present(input.toolName);
    return hook(toolName === input.toolName ? input : { ...input, toolName }, signal);
  };
}

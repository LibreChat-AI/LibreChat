import type { LCTool, LCToolRegistry } from '@librechat/agents';

/** An agent in a run's graph, with the eager subagents and graph members it carries. */
export interface ToolHolder {
  toolDefinitions?: LCTool[];
  toolRegistry?: LCToolRegistry;
  subagentAgentConfigs?: readonly (ToolHolder | null | undefined)[];
  subagentGraphConfigs?: readonly {
    memberConfigs: readonly (ToolHolder | null | undefined)[];
  }[];
}

type Roots = readonly (ToolHolder | null | undefined)[];

/** Tells a feature's own definition from another tool that took the same name. */
type IsOwn = (definition: Pick<LCTool, 'name' | 'description'> | undefined) => boolean;

/** Every agent reachable from `roots` through eager subagents and graph members, once. */
function collect(roots: Roots): ToolHolder[] {
  const visited = new Set<ToolHolder>();
  const pending = [...roots];
  for (let index = 0; index < pending.length; index++) {
    const agent = pending[index];
    if (agent == null || visited.has(agent)) continue;
    visited.add(agent);
    pending.push(...(agent.subagentAgentConfigs ?? []));
    for (const graph of agent.subagentGraphConfigs ?? []) {
      pending.push(...graph.memberConfigs);
    }
  }
  return [...visited];
}

/** Those of `names` that some agent reachable from `roots` holds. */
export function heldTools(roots: Roots, names: readonly string[], isOwn: IsOwn): string[] {
  const agents = collect(roots);
  return names.filter((name) =>
    agents.some(
      ({ toolRegistry, toolDefinitions }) =>
        isOwn(toolRegistry?.get(name)) ||
        toolDefinitions?.some((def) => def.name === name && isOwn(def)) === true,
    ),
  );
}

/**
 * Removes the named tools from every agent reachable from `roots`, in place. Only a feature's
 * own definitions are removed; another tool with the same name stays. The executor loads a tool
 * from the agent's own registry, so a removed tool can neither be shown to the model nor run
 * when the model names it anyway.
 */
export function removeHeldTools(roots: Roots, names: readonly string[], isOwn: IsOwn): void {
  if (names.length === 0) return;
  const removed = new Set(names);
  const isRemoved = (def: LCTool) => removed.has(def.name) && isOwn(def);
  for (const agent of collect(roots)) {
    for (const name of names) {
      if (isOwn(agent.toolRegistry?.get(name))) agent.toolRegistry?.delete(name);
    }
    if (agent.toolDefinitions?.some(isRemoved) === true) {
      agent.toolDefinitions = agent.toolDefinitions.filter((def) => !isRemoved(def));
    }
  }
}

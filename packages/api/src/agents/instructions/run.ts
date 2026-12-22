import type { SubagentResolveContext } from '@librechat/agents';
import type { AgentRunContext, AgentWithTools } from '../context';
import type { AgentMemories } from '../chat/memories';
import { applyContextToAgent } from '../context';

type ApplyContext = typeof applyContextToAgent;

/** What completes the instructions of the agents of one run. */
export interface RunInstructions
  extends Pick<
    Parameters<ApplyContext>[0],
    'user' | 'logger' | 'mcpManager' | 'configServers' | 'resolveMCPConfig'
  > {
  /** What an agent is told about the person. Each entry point has its own rule. */
  readMemories: (agent: AgentWithTools) => Promise<AgentMemories>;
  /** Text that every agent of the run gets. */
  shared?: string;
  /** Optional turn-context scoping for each agent's run context before it is applied. */
  scopeRunContext?: (agent: AgentWithTools, runContext: AgentRunContext) => AgentRunContext;
  applyContext?: ApplyContext;
}

/**
 * Completes an agent's instructions before its first model call: with those of its MCP servers,
 * the text the run shares, what it is told about the person, and the text of its files. Returns
 * the memories that the content filter has to check.
 */
export async function completeInstructions(
  agent: AgentWithTools,
  files: string | undefined,
  {
    shared,
    readMemories,
    scopeRunContext,
    applyContext = applyContextToAgent,
    ...options
  }: RunInstructions,
): Promise<AgentMemories['contents']> {
  const { context, contents } = await readMemories(agent);
  const baseRunContext: AgentRunContext = { rag: shared, memory: context, agentFiles: files };
  await applyContext({
    ...options,
    agent,
    agentId: agent.id,
    runContext: scopeRunContext ? scopeRunContext(agent, baseRunContext) : baseRunContext,
  });
  return contents;
}

/** The agents that a configuration holds, loaded and not yet loaded. */
interface AgentTree<T> {
  id?: string;
  subagentAgentConfigs?: { values(): Iterable<T> };
  subagentGraphConfigs?: readonly { memberConfigs: readonly T[] }[];
  lazySubagentConfigs?: readonly LateAgent<T>[];
}

export interface LateAgent<T> extends AgentTree<T> {
  /** Loads the agent once the model calls it. */
  resolve?: (context: SubagentResolveContext) => Promise<T>;
}

/** The loaded agents of a run, each ID once: the given ones, their subagents and their teams. */
export function collectLoadedAgents<T extends AgentTree<T>>(
  roots: Iterable<T | null | undefined>,
): T[] {
  const byId = new Map<string, T>();
  const pending = [...roots];
  for (let index = 0; index < pending.length; index++) {
    const agent = pending[index];
    if (!agent?.id || byId.has(agent.id)) continue;
    byId.set(agent.id, agent);
    pending.push(...(agent.subagentAgentConfigs?.values() ?? []));
    for (const graph of agent.subagentGraphConfigs ?? []) pending.push(...graph.memberConfigs);
  }
  return [...byId.values()];
}

/**
 * Has `prepare` complete each subagent that is only loaded once the model calls it, before it
 * runs, and those it loads in turn. An agent that two calls load at the same time is prepared
 * once, and both wait for it.
 */
export function prepareLateAgents<T extends AgentTree<T>>(
  roots: Iterable<T | null | undefined>,
  {
    prepared,
    collect,
    prepare,
  }: {
    /** The agents that are complete already. */
    prepared: Iterable<T | null | undefined>;
    /** Which agents come with one that was just loaded. */
    collect: (roots: T[]) => T[];
    prepare: (agents: T[]) => Promise<void>;
  },
): void {
  const wrapped = new WeakSet<LateAgent<T>>();
  const preparations = new WeakMap<T, Promise<void>>();
  for (const agent of prepared) if (agent) preparations.set(agent, Promise.resolve());

  const wrap = (configs: Iterable<T | null | undefined>): void => {
    const visited = new WeakSet<AgentTree<T>>();
    const pending: (AgentTree<T> | null | undefined)[] = [...configs];
    for (let index = 0; index < pending.length; index++) {
      const config = pending[index];
      if (!config || visited.has(config)) continue;
      visited.add(config);
      pending.push(...(config.subagentAgentConfigs?.values() ?? []));
      for (const graph of config.subagentGraphConfigs ?? []) pending.push(...graph.memberConfigs);
      for (const late of config.lazySubagentConfigs ?? []) {
        pending.push(late);
        const { resolve } = late;
        if (wrapped.has(late) || typeof resolve !== 'function') continue;
        wrapped.add(late);
        late.resolve = async (context) => {
          const agent = await resolve(context);
          const agents = collect([agent]);
          const fresh = agents.filter((item) => !preparations.has(item));
          if (fresh.length > 0) {
            const preparation = prepare(fresh);
            for (const item of fresh) preparations.set(item, preparation);
          }
          await Promise.all(agents.map((item) => preparations.get(item)));
          wrap(agents);
          return agent;
        };
      }
    }
  };
  wrap(roots);
}

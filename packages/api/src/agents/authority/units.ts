import type { AgentGraphNode, AppConfig } from '@librechat/data-schemas';
import type { ParsedServerConfig } from '~/mcp/types';
import { bindAgentKey } from '~/agents/credentials/server';

/** One server as some of a run's agents use it: together with the person's values, or one alone. */
export interface ServerUnit {
  server: string;
  serverConfig?: ParsedServerConfig;
  /** The tools that are selected by name. */
  required: string[];
  /** The agents that use the server this way. */
  owners: Set<string>;
  /** Which of these agents select each of the tools. */
  tools: Map<string, Set<string>>;
}

/** The server for the agents that share the person's values, and once for each with its own key. */
export function splitByKey(
  unit: ServerUnit,
  agents: ReadonlyMap<string, AgentGraphNode>,
  config?: Pick<AppConfig, 'endpoints'> | null,
): ServerUnit[] {
  const { server, serverConfig, required, owners, tools } = unit;
  if (!serverConfig) return [unit];
  const bound = new Map<string, ParsedServerConfig>();
  for (const ownerId of owners) {
    const agent = agents.get(ownerId);
    const own = bindAgentKey(serverConfig, { serverName: server, agent, config });
    if (own.agentKey) bound.set(ownerId, own);
  }
  if (bound.size === 0) return [unit];

  const pick = (members: Set<string>, settings: ParsedServerConfig): ServerUnit => {
    const picked = new Map<string, Set<string>>();
    for (const [tool, users] of tools) {
      const own = [...users].filter((ownerId) => members.has(ownerId));
      if (own.length > 0) picked.set(tool, new Set(own));
    }
    return {
      server,
      serverConfig: settings,
      owners: members,
      tools: picked,
      required: required.filter((tool) => picked.has(tool)),
    };
  };
  const shared = new Set([...owners].filter((ownerId) => !bound.has(ownerId)));
  return [
    ...(shared.size > 0 ? [pick(shared, serverConfig)] : []),
    ...[...bound].map(([ownerId, settings]) => pick(new Set([ownerId]), settings)),
  ];
}

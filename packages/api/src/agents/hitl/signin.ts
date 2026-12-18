import type { LCTool } from '@librechat/agents';
import type { MCPToolsAdded } from '~/mcp/signin';
import { getMCPSignInRunner } from '~/mcp/signin';

interface SignInAgent {
  id: string;
  toolDefinitions?: LCTool[];
}

export interface MCPSignInToolTracker<Agent extends SignInAgent> {
  addAgent: (agent: Agent) => void;
  /** Whether a call is to an agent's sign-in tool, which does nothing but ask the user. */
  covers: (call: { executingAgentId?: string; toolName: string }) => boolean;
}

/**
 * Knows a run's MCP sign-in tools, agent by agent. A tool's name is not enough: a server may
 * offer a tool of the same name, and another agent of the run may hold that one.
 *
 * `onAdded` is told of the tools a sign-in gave an agent, with the agent as it now stands, so
 * that what the run checks tool calls against covers them before their first call.
 */
export function createMCPSignInToolTracker<Agent extends SignInAgent>(
  onAdded: (agent: Agent, added: MCPToolsAdded) => void,
): MCPSignInToolTracker<Agent> {
  const known = new WeakSet<Agent>();
  const surfaces = new Map<string, LCTool[][]>();
  return {
    addAgent(agent) {
      if (known.has(agent)) return;
      known.add(agent);
      const definitions = [...(agent.toolDefinitions ?? [])];
      surfaces.set(agent.id, [...(surfaces.get(agent.id) ?? []), definitions]);
      for (const definition of agent.toolDefinitions ?? []) {
        getMCPSignInRunner(definition)?.onAdded((added) => {
          definitions.push(...added.toolDefinitions);
          onAdded({ ...agent, toolDefinitions: [...definitions] }, added);
        });
      }
    },
    /** An agent ID may stand for two copies of an agent; a real tool in either keeps its rules. */
    covers({ executingAgentId, toolName }) {
      if (executingAgentId == null) return false;
      const named = (surfaces.get(executingAgentId) ?? []).flatMap((definitions) =>
        definitions.filter(({ name }) => name === toolName),
      );
      return named.length > 0 && named.every((definition) => getMCPSignInRunner(definition));
    },
  };
}

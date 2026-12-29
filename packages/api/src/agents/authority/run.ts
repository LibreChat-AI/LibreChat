import { Constants, DEFAULT_HOOK_TIMEOUT_MS } from '@librechat/agents';
import {
  Tools,
  AgentCapabilities,
  normalizeServerName,
  Constants as ProviderConstants,
} from 'librechat-data-provider';
import type { RunGrantIdentity } from 'librechat-data-provider';
import type { HookCallback } from '@librechat/agents';
import type { RunGrantExecution, PolicyWording } from './execution';
import { ASK_USER_QUESTION_TOOL_NAME } from '~/agents/hitl/askUserQuestionTool';
import { SET_MEMORY_TOOL_NAME, DELETE_MEMORY_TOOL_NAME } from '~/agents/memory';
import { isStatefulCodeEnvironmentToolName } from '~/agents/hitl/byom';
import { AGENT_BUILDER_READ_TOOL_NAMES } from '~/agents/builder';
import { ARTIFACT_READ_TOOL_NAMES } from '~/exhibit/tools/names';
import { CHECK_BACKGROUND_TASK_NAME } from '~/agents/background';
import { SUBSCRIBE_TOOL_NAMES } from '~/agents/events/names';
import { SCHEDULE_TOOL_NAMES } from '~/schedules/names';
import { WATCH_TOOLS } from '~/agents/events/controls';
import { getMCPSignInRunner } from '~/mcp/signin';
import { getSavedToolAliases } from '~/mcp/alias';
import { RunGrantPolicyError } from './policy';

const MEMORY_TOOL_NAMES = new Set<string>([SET_MEMORY_TOOL_NAME, DELETE_MEMORY_TOOL_NAME]);
/** What the skill catalog registers for an agent: the tool that runs a skill, and its file reader. */
const SKILL_TOOL_NAMES = new Set<string>([Constants.SKILL_TOOL, Constants.READ_FILE]);

interface HandoffEdge {
  from: string | string[];
  to: string | string[];
  edgeType?: 'handoff' | 'direct';
  /** Only presence is used; evaluation and destination validation remain SDK-owned. */
  condition?: unknown;
}

interface PolicyTool {
  name: string;
  toolType?: string;
  serverName?: string;
  mcpRawServerName?: string;
}
export interface PolicyAgent {
  id: string;
  toolDefinitions?: readonly PolicyTool[];
  toolRegistry?: ReadonlyMap<string, PolicyTool>;
  mcpToolAliases?: readonly { name: string; aliasName: string }[];
  backgroundToolNames?: readonly string[];
  subagentAgentConfigs?: readonly PolicyAgent[];
  subagentGraphConfigs?: readonly {
    definition?: { edges: readonly HandoffEdge[] };
    memberConfigs: readonly PolicyAgent[];
  }[];
}

/** What a run says under a subject that has no words of its own. */
const PLAIN: PolicyWording = {
  leftOut: 'The owner has not allowed this tool. Continue without it.',
  ask: 'owner_approval',
};

/**
 * An enrolled run uses what its owner allowed: the MCP tools and the other tools the grant
 * lists, the SDK's own controls, and nothing else.
 *
 * That is the policy of a grant that covers the run's tools (`coversTools`). A grant that
 * limits MCP tools only leaves the agents' other tools alone, and each MCP call is checked
 * against it where the call is made. Under such a grant this policy decides one thing:
 * whether work may go to the background.
 */
export function createRunPolicy(
  execution: RunGrantExecution<RunGrantIdentity>,
  agents: readonly PolicyAgent[],
  edges: readonly HandoffEdge[] = [],
  recordDenial?: (error: RunGrantPolicyError) => Promise<boolean>,
): {
  hook: HookCallback<'PreToolUse'>;
  receipt: HookCallback<'PreToolUse'>;
  registerAgent: (agent: PolicyAgent) => void;
} {
  const wording = execution.wording ?? PLAIN;
  const mcpTools = new Map<string, Set<string>>();
  /**
   * MCP tools an agent has that the owner did not allow. Only a tool whose server and name
   * can be read off its key is listed: anything else is left to the check at the call.
   */
  const leftOut = new Map<string, Set<string>>();
  const aliasesByAgent = new Map<string, Map<string, Set<string>>>();
  const addAlias = (agentId: string, name: string, aliasName: string): void => {
    if (!aliasName || aliasName === name) return;
    let byTool = aliasesByAgent.get(agentId);
    if (!byTool) {
      byTool = new Map<string, Set<string>>();
      aliasesByAgent.set(agentId, byTool);
    }
    let set = byTool.get(name);
    if (!set) {
      set = new Set<string>();
      byTool.set(name, set);
    }
    set.add(aliasName);
  };
  const isLeftOut = (agentId: string, name: string, tool: PolicyTool): boolean => {
    if (!execution.enrolled) return false;
    /** Stands for tools the owner did allow, and does nothing but report the missing sign-in. */
    if (getMCPSignInRunner(tool)) return false;
    const servers = [tool.mcpRawServerName, tool.serverName].filter((server): server is string =>
      Boolean(server),
    );
    const candidateKeys = [name, ...(aliasesByAgent.get(agentId)?.get(name) ?? [])];
    const selections = servers.flatMap((server) =>
      [server, normalizeServerName(server)]
        .map((spelling) => `${ProviderConstants.mcp_delimiter}${spelling}`)
        .flatMap((suffix) =>
          candidateKeys
            .filter((key) => key.endsWith(suffix) && key.length > suffix.length)
            .map((key) => key.slice(0, -suffix.length)),
        ),
    );
    return (
      selections.length > 0 &&
      !servers.some((server) =>
        selections.some((selection) => execution.grants(agentId, server, selection)),
      )
    );
  };
  const handoffs = new Map<string, Set<string>>();
  const backgroundTools = new Map<string, Set<string>>();
  const registerGraph = (
    members: readonly PolicyAgent[],
    admittedEdges: readonly HandoffEdge[],
  ): void => {
    const ids = new Set(members.map(({ id }) => id));
    for (const edge of admittedEdges) {
      const sources = Array.isArray(edge.from) ? edge.from : [edge.from];
      const targets = Array.isArray(edge.to) ? edge.to : [edge.to];
      // Match SDK categorization, including its implicit one-to-many direct edge.
      if (
        edge.edgeType === 'direct' ||
        (edge.edgeType == null &&
          edge.condition == null &&
          sources.length === 1 &&
          targets.length > 1) ||
        !targets.length ||
        !targets.every((id) => ids.has(id))
      )
        continue;
      const names =
        edge.condition != null
          ? ['conditional_transfer']
          : targets.map((id) => `${Constants.LC_TRANSFER_TO_}${id}`);
      for (const source of sources) {
        if (!ids.has(source)) continue;
        const controls = handoffs.get(source) ?? new Set<string>();
        for (const name of names) controls.add(name);
        handoffs.set(source, controls);
      }
    }
  };
  const registerAgent = (root: PolicyAgent): void => {
    const queue = [root];
    const visited = new Set<PolicyAgent>();
    for (const agent of queue) {
      if (visited.has(agent)) continue;
      visited.add(agent);
      queue.push(...(agent.subagentAgentConfigs ?? []));
      for (const graph of agent.subagentGraphConfigs ?? []) {
        queue.push(...graph.memberConfigs);
        registerGraph(graph.memberConfigs, graph.definition?.edges ?? []);
      }
      for (const alias of agent.mcpToolAliases ?? []) {
        addAlias(agent.id, alias.name, alias.aliasName);
      }
      const names = mcpTools.get(agent.id) ?? new Set<string>();
      const left = leftOut.get(agent.id) ?? new Set<string>();
      const register = (name: string, tool: PolicyTool): void => {
        for (const saved of getSavedToolAliases(tool) ?? []) {
          addAlias(agent.id, name, saved);
        }
        names.add(name);
        if (isLeftOut(agent.id, name, tool)) left.add(name);
      };
      for (const tool of agent.toolDefinitions ?? []) {
        if (tool.toolType === 'mcp' && tool.serverName) register(tool.name, tool);
      }
      for (const [name, tool] of agent.toolRegistry ?? []) {
        if (tool.toolType === 'mcp' && (tool.mcpRawServerName || tool.serverName))
          register(name, tool);
      }
      mcpTools.set(agent.id, names);
      leftOut.set(agent.id, left);
      backgroundTools.set(agent.id, new Set(agent.backgroundToolNames ?? []));
    }
  };
  agents.forEach(registerAgent);
  registerGraph(agents, edges);
  /**
   * Tools the host or the SDK adds to a run, which no owner selects and no grant lists. The
   * background poll is one: a run that may send work to the background must be able to ask
   * what became of it. Watching is another: the host offers it only when the owner let the
   * subscription watch, and it acts only on this conversation's own watches.
   */
  const controls = new Set<string>([
    Constants.SUBAGENT,
    Constants.TOOL_SEARCH,
    ASK_USER_QUESTION_TOOL_NAME,
    CHECK_BACKGROUND_TASK_NAME,
    ...WATCH_TOOLS,
  ]);
  /**
   * Whether the grant lists this tool of the agent's, one that is not an MCP tool. Some items
   * the owner allows run as tools of other names: the code environment's tools are all allowed
   * by code execution, the two memory tools by memory, and the tools an agent reads and
   * runs its skills with by skills, and the read tools of the Agent Builder and of the
   * artifact library, and the schedule and subscribe tools the run holds, by their markers.
   */
  const allowsTool = (agentId: string, name: string): boolean =>
    execution.grantsTool(agentId, name) ||
    (isStatefulCodeEnvironmentToolName(name) &&
      execution.grantsTool(agentId, Tools.execute_code)) ||
    (MEMORY_TOOL_NAMES.has(name) && execution.grantsTool(agentId, Tools.memory)) ||
    (SKILL_TOOL_NAMES.has(name) && execution.grantsTool(agentId, AgentCapabilities.skills)) ||
    (AGENT_BUILDER_READ_TOOL_NAMES.has(name) &&
      execution.grantsTool(agentId, AgentCapabilities.agent_builder)) ||
    (ARTIFACT_READ_TOOL_NAMES.has(name) &&
      execution.grantsTool(agentId, AgentCapabilities.artifact_tools)) ||
    // All of them: a run without the operator's leave to write holds only the one that lists.
    (SCHEDULE_TOOL_NAMES.has(name) && execution.grantsTool(agentId, AgentCapabilities.schedule)) ||
    (SUBSCRIBE_TOOL_NAMES.has(name) && execution.grantsTool(agentId, AgentCapabilities.subscribe));
  // A run held without a grant starts nothing in the background: what it started would
  // finish in a turn of its own, after this hook. Under a grant whose subject that turn can
  // find again (`detaches`), the turn resolves the grant itself, so background work is
  // allowed like any other use of the tool. Under any other grant it stays refused.
  const detached = (input: Parameters<HookCallback<'PreToolUse'>>[0]): boolean =>
    !(execution.enrolled && execution.detaches) &&
    input.toolInput.run_in_background === true &&
    (input.toolName === Constants.SUBAGENT ||
      (input.executingAgentId != null &&
        backgroundTools.get(input.executingAgentId)?.has(input.toolName) === true));
  /**
   * Whether the call is this policy's to decide. Every call is, under a grant that covers the
   * run's tools. Under one that limits MCP tools only, a tool that is not an MCP tool is none
   * of the grant's business and an MCP tool is checked where it is called, so nothing is read
   * and nothing is said here, except for work a grant its completion turn could not find
   * again would send to the background.
   */
  const decides = (input: Parameters<HookCallback<'PreToolUse'>>[0]): boolean =>
    execution.coversTools || (execution.enrolled && detached(input));
  const denied = (input: Parameters<HookCallback<'PreToolUse'>>[0]): boolean => {
    const agentId = input.executingAgentId;
    if (detached(input)) return true;
    return !(
      // An ordinary run is its subject's graph, root included. A completion turn is addressed
      // to the agent that started the work, which the root may only have handed off to.
      (
        (execution.completion || mcpTools.has(execution.identity.agentId)) &&
        agentId != null &&
        mcpTools.has(agentId) &&
        (controls.has(input.toolName) ||
          handoffs.get(agentId)?.has(input.toolName) === true ||
          mcpTools.get(agentId)!.has(input.toolName) ||
          allowsTool(agentId, input.toolName))
      )
    );
  };
  const decisions = new WeakMap<object, Promise<RunGrantPolicyError | undefined>>();
  const failure = (input: Parameters<HookCallback<'PreToolUse'>>[0]) => {
    const pending = decisions.get(input);
    if (pending) return pending;
    const evaluated = (async () => {
      // One deadline for both reads: a slow first leaves the second only what remains, so the
      // refusal is always returned before the SDK gives up on the hook and lets the tool run.
      const deadline = Date.now() + DEFAULT_HOOK_TIMEOUT_MS / 2;
      try {
        await execution.checkEnrollment(deadline);
      } catch (error) {
        return new RunGrantPolicyError(
          error instanceof RunGrantPolicyError ? error.failure.reason : 'dependency_unavailable',
          '',
          input.executingAgentId,
        );
      }
      if (execution.enrolled)
        return denied(input)
          ? new RunGrantPolicyError('tool_policy_denied', '', input.executingAgentId)
          : undefined;
      // No grant. Once one is required the run may use none of its tools: an MCP call is
      // refused where it is made, and any other tool here, with the same reason.
      let held: boolean;
      try {
        held = denied(input) && (await execution.needsGrant(deadline));
      } catch {
        return new RunGrantPolicyError('dependency_unavailable', '', input.executingAgentId);
      }
      return held
        ? new RunGrantPolicyError('consent_missing', '', input.executingAgentId)
        : undefined;
    })();
    decisions.set(input, evaluated);
    return evaluated;
  };
  return {
    registerAgent,
    hook: async (input) => {
      if (!decides(input)) return {};
      const error = await failure(input);
      if (error) return { decision: 'deny', reason: error.message };
      if (input.executingAgentId == null) return {};
      // The owner left this tool out on purpose. The model is told and the run goes on: it is
      // not a failure of the run, so nothing is recorded against it. Should this hook
      // be skipped, the call is still refused where it is made, and that refusal is recorded.
      if (leftOut.get(input.executingAgentId)?.has(input.toolName) === true)
        return { decision: 'deny', reason: wording.leftOut };
      // Pauses the run where it can pause. The call itself is checked again when it is made.
      const askKeys = [
        input.toolName,
        ...(aliasesByAgent.get(input.executingAgentId)?.get(input.toolName) ?? []),
      ];
      return askKeys.some((key) => execution.asksAbout(input.executingAgentId!, key))
        ? { decision: 'ask', reason: wording.ask }
        : {};
    },
    // Separate hook: a failed or timed-out receipt must never erase the immediate deny.
    receipt: async (input) => {
      if (!decides(input)) return {};
      const error = await failure(input);
      if (error) await recordDenial?.(error);
      return {};
    },
  };
}

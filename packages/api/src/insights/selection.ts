import { Constants, AgentCapabilities, normalizeServerName } from 'librechat-data-provider';
import type { UsageMethods } from '@librechat/data-schemas';
import { SUBSCRIBE_TOOL_NAMES } from '~/agents/events/names';
import { AGENT_BUILDER_TOOL_NAMES } from '~/agents/builder';
import { ARTIFACT_TOOL_NAMES } from '~/exhibit/tools/names';
import { getUncoveredActionTools } from '~/actions/update';
import { buildHistoricalToolNames } from '~/agents/tools';
import { SCHEDULE_TOOL_NAMES } from '~/schedules/names';

const expansions = new Map<string, Iterable<string>>([
  [AgentCapabilities.agent_builder, AGENT_BUILDER_TOOL_NAMES],
  [AgentCapabilities.artifact_tools, ARTIFACT_TOOL_NAMES],
  [AgentCapabilities.schedule, SCHEDULE_TOOL_NAMES],
  [AgentCapabilities.subscribe, SUBSCRIBE_TOOL_NAMES],
]);

/** The names a saved agent can supply, independently of who ran it. */
export function selectedTools(agent: Awaited<ReturnType<UsageMethods['getUsageAgentTools']>>): {
  names: string[];
  servers: string[];
} {
  const removed = new Set(getUncoveredActionTools(agent.tools, agent.actions));
  const tools = agent.tools.filter((name) => !removed.has(name));
  const names = buildHistoricalToolNames({
    configuredToolNames: tools,
    rawMcpServerNames: agent.servers,
    toolOptions: agent.options,
    skillsAvailable: agent.skills,
    skillAuthoringAvailable: agent.authoring,
    codeExecutionAvailable: tools.includes(AgentCapabilities.execute_code),
    memoryAvailable: tools.includes(AgentCapabilities.memory),
    deferredToolsAvailable: true,
    programmaticToolsAvailable: true,
    backgroundToolsAvailable: true,
  });
  const servers = new Set<string>();
  const all = Constants.mcp_all + Constants.mcp_delimiter;
  for (const name of tools) {
    for (const child of expansions.get(name) ?? []) names.add(child);
    if (name.startsWith(all) && name.length > all.length) {
      servers.add(normalizeServerName(name.slice(all.length)));
    }
  }
  return { names: [...names], servers: [...servers] };
}

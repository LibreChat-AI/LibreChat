import { Constants } from '@librechat/agents';
import { Tools, AgentCapabilities } from 'librechat-data-provider';
import type { ToolNeeds } from 'librechat-data-provider';
import { SET_MEMORY_TOOL_NAME, DELETE_MEMORY_TOOL_NAME } from '~/agents/memory';
import { isStatefulCodeEnvironmentToolName } from '~/agents/hitl/byom';
import { AGENT_BUILDER_READ_TOOL_NAMES } from '~/agents/builder';
import { ARTIFACT_READ_TOOL_NAMES } from '~/exhibit/tools/names';
import { SUBSCRIBE_TOOL_NAMES } from '~/agents/events/names';
import { SCHEDULE_TOOL_NAMES } from '~/schedules/names';

/**
 * Some items an owner allows run as tools of other names: the code environment's tools are all
 * allowed by code execution, the two memory tools by memory, the tools an agent reads and runs
 * its skills with by skills, and the read tools of the Agent Builder and of the artifact library,
 * and the schedule and subscribe tools a run holds, by their markers.
 */
const MARKERS: ReadonlyArray<readonly [item: string, runs: (name: string) => boolean]> = [
  [Tools.execute_code, isStatefulCodeEnvironmentToolName],
  [Tools.memory, (name) => name === SET_MEMORY_TOOL_NAME || name === DELETE_MEMORY_TOOL_NAME],
  /** What the skill catalog registers: the tool that runs a skill, and its file reader. */
  [
    AgentCapabilities.skills,
    (name) => name === Constants.SKILL_TOOL || name === Constants.READ_FILE,
  ],
  [AgentCapabilities.agent_builder, (name) => AGENT_BUILDER_READ_TOOL_NAMES.has(name)],
  [AgentCapabilities.artifact_tools, (name) => ARTIFACT_READ_TOOL_NAMES.has(name)],
  // All of them: a run without the operator's leave to write holds only the one that lists.
  [AgentCapabilities.schedule, (name) => SCHEDULE_TOOL_NAMES.has(name)],
  [AgentCapabilities.subscribe, (name) => SUBSCRIBE_TOOL_NAMES.has(name)],
];

/** The items of a grant that stand for the tool a run calls by this name. */
export const grantMarkers = (name: string): string[] =>
  MARKERS.flatMap(([item, runs]) => (runs(name) ? [item] : []));

/**
 * The same needs by the items a grant names, where the agent named tools as it calls them. A tool
 * that comes with more than one item keeps its name until `offeredItems` sees what is on offer.
 */
export const grantNeeds = ({ tools, ...needs }: ToolNeeds): ToolNeeds => ({
  ...needs,
  tools: [
    ...new Set(
      tools.map((name) => {
        const markers = grantMarkers(name);
        return markers.length === 1 ? markers[0] : name;
      }),
    ),
  ],
});

import { AgentCapabilities } from 'librechat-data-provider';
import type { TPlugin, TSkillSummary, Action } from 'librechat-data-provider';
import type { AgentItem, McpItem, SkillItem, BuiltinId } from './types';
import type { MCPServerInfo } from '~/common';
import { compareMCPServerNames } from '~/components/MCP/mcpServerUtils';
import { pluginNeedsAuth } from './auth';
import { builtinNames } from './names';

/** Maps skill summaries to catalog items, flagging the current user's own skills. */
export function buildSkillItems(skills: TSkillSummary[], currentUserId?: string): SkillItem[] {
  return skills.map((skill) => ({
    kind: 'skill',
    id: skill._id,
    name: skill.name,
    description: skill.description ?? '',
    iconKey: 'skill',
    skill,
    ownedByUser: currentUserId != null && skill.author === currentUserId,
  }));
}

export interface BuildCatalogInputs {
  agentsConfig: { capabilities: string[] };
  regularTools: TPlugin[];
  mcpServersMap: Map<string, MCPServerInfo>;
  skills: TSkillSummary[];
  actions: Action[];
  /**
   * Role grants gating catalog inclusion. `mcp` and `skills` gate their own item
   * kinds; the rest gate the matching builtin (see `BUILTIN_ROLE_PERMISSIONS`) on
   * top of its admin-enabled capability, so a builtin has to clear both.
   */
  permissions: {
    mcp: boolean;
    skills: boolean;
    webSearch: boolean;
    runCode: boolean;
    fileSearch: boolean;
    /** `AGENTS.CREATE`, which the Agent Builder card needs on top of its capability. */
    agentBuilder: boolean;
    /** `ARTIFACTS.USE`, which the artifact library card needs on top of its capability. */
    artifacts: boolean;
    /** `SCHEDULES.USE`, which the schedule card needs on top of its capability. */
    schedules: boolean;
    /** `AGENT_EVENTS.USE`, which the subscriptions card needs on top of its capability. */
    events: boolean;
  };
  /**
   * Id of the signed-in user. When provided, skills authored by this user are
   * flagged `ownedByUser` so the "Made by you" view can surface them. Optional
   * to keep existing callers working; absent means no item is owned.
   */
  currentUserId?: string;
  /**
   * Maps a builtin capability id (e.g. `web_search`, `execute_code`) to whether
   * it still needs setup (USER_PROVIDED + unauthenticated). Threaded from
   * `useVerifyAgentToolAuth` by the caller. Absent entries leave `status`
   * undefined, so builtins are treated as ready until proven otherwise.
   */
  builtinAuthMap?: Map<string, boolean>;
  /**
   * Whether the Memory capability should be offered. Unlike the other builtins,
   * Memory is gated by permission and user personalization in addition to the
   * admin-enabled capability, so the caller collapses all of that into a single
   * flag (see `showMemory` in `ToolsSection`) instead of deriving it from
   * `agentsConfig.capabilities` here.
   */
  showMemory?: boolean;
  /**
   * Whether `web_search` uses USER_PROVIDED auth (a user-managed key). Drives the
   * cog-vs-info affordance on the web_search card/row: configurable only when a
   * user key exists; SYSTEM_DEFINED deployments have nothing to configure.
   */
  webSearchUserProvided?: boolean;
}

interface BuiltinDef {
  id: BuiltinId;
  iconKey: string;
  nameKey: string;
  descriptionKey: string;
}

const BUILTIN_DEFINITIONS: BuiltinDef[] = [
  {
    id: AgentCapabilities.execute_code,
    iconKey: 'execute_code',
    nameKey: builtinNames.execute_code,
    descriptionKey: 'com_agents_run_code_info',
  },
  {
    id: AgentCapabilities.web_search,
    iconKey: 'web_search',
    nameKey: builtinNames.web_search,
    descriptionKey: 'com_agents_search_info',
  },
  {
    id: AgentCapabilities.artifacts,
    iconKey: 'artifacts',
    nameKey: builtinNames.artifacts,
    descriptionKey: 'com_ui_artifacts_subtext',
  },
  {
    id: AgentCapabilities.file_search,
    iconKey: 'file_search',
    nameKey: builtinNames.file_search,
    descriptionKey: 'com_agents_file_search_info',
  },
];

/** Role grant each builtin needs on top of its capability. A builtin absent here
 *  (`artifacts`) carries no role permission and passes on the capability alone. */
const BUILTIN_ROLE_PERMISSIONS: Partial<Record<BuiltinId, 'webSearch' | 'runCode' | 'fileSearch'>> =
  {
    [AgentCapabilities.execute_code]: 'runCode',
    [AgentCapabilities.web_search]: 'webSearch',
    [AgentCapabilities.file_search]: 'fileSearch',
  };

function countEndpoints(settings: Action['settings']): number {
  if (settings == null) {
    return 0;
  }
  const paths = (settings as { paths?: unknown }).paths;
  if (paths == null || typeof paths !== 'object') {
    return 0;
  }
  return Object.keys(paths).length;
}

export function buildCatalog(inputs: BuildCatalogInputs): AgentItem[] {
  const items: AgentItem[] = [
    {
      kind: 'builtin',
      id: 'handoffs',
      iconKey: 'handoffs',
      name: builtinNames.handoffs,
      description: 'com_ui_agent_handoffs_subtitle',
    },
  ];

  const enabled = new Set(inputs.agentsConfig.capabilities);
  if (enabled.has(AgentCapabilities.subagents)) {
    items.unshift({
      kind: 'builtin',
      id: AgentCapabilities.subagents,
      iconKey: 'subagents',
      name: builtinNames.subagents,
      description: 'com_ui_agent_subagents_subtitle',
    });
  }
  if (enabled.has(AgentCapabilities.subagent_graphs)) {
    items.push({
      kind: 'builtin',
      id: AgentCapabilities.subagent_graphs,
      iconKey: 'subagent_graphs',
      name: builtinNames.subagent_graphs,
      description: 'com_ui_agent_graphs_hint',
    });
  }
  for (const def of BUILTIN_DEFINITIONS) {
    if (!enabled.has(def.id)) {
      continue;
    }
    const roleGrant = BUILTIN_ROLE_PERMISSIONS[def.id];
    if (roleGrant != null && !inputs.permissions[roleGrant]) {
      continue;
    }
    items.push({
      kind: 'builtin',
      id: def.id,
      iconKey: def.iconKey,
      name: def.nameKey,
      description: def.descriptionKey,
      status: inputs.builtinAuthMap?.get(def.id) === true ? 'needs_setup' : undefined,
      userProvidedAuth:
        def.id === AgentCapabilities.web_search ? inputs.webSearchUserProvided === true : undefined,
    });
  }

  /**
   * Native tool presented with the builtins (it ships with the app and pauses
   * the run like a first-class feature), while remaining an `agent.tools`
   * entry mechanically. Availability is its OWN capability (like execute_code /
   * web_search), NOT the generic `tools` one — the admin gates questions
   * independently via `endpoints.agents.capabilities` — AND the server must
   * still list the plugin (admin didn't filter it out).
   */
  if (
    enabled.has(AgentCapabilities.ask_user_question) &&
    inputs.regularTools.some((plugin) => plugin.pluginKey === 'ask_user_question')
  ) {
    items.push({
      kind: 'builtin',
      id: 'ask_user_question',
      iconKey: 'ask_user_question',
      name: builtinNames.ask_user_question,
      description: 'com_agents_ask_user_info',
    });
  }

  if (enabled.has(AgentCapabilities.agent_builder) && inputs.permissions.agentBuilder) {
    items.push({
      kind: 'builtin',
      id: AgentCapabilities.agent_builder,
      iconKey: 'agent_builder',
      name: builtinNames.agent_builder,
      description: 'com_agents_agent_builder_info',
    });
  }

  if (enabled.has(AgentCapabilities.artifact_tools) && inputs.permissions.artifacts) {
    items.push({
      kind: 'builtin',
      id: AgentCapabilities.artifact_tools,
      iconKey: 'artifact_tools',
      name: builtinNames.artifact_tools,
      description: 'com_agents_artifact_library_info',
    });
  }

  if (enabled.has(AgentCapabilities.schedule) && inputs.permissions.schedules) {
    items.push({
      kind: 'builtin',
      id: AgentCapabilities.schedule,
      iconKey: 'schedule',
      name: builtinNames.schedule,
      description: 'com_agents_schedule_info',
    });
  }

  if (enabled.has(AgentCapabilities.subscribe) && inputs.permissions.events) {
    items.push({
      kind: 'builtin',
      id: AgentCapabilities.subscribe,
      iconKey: 'subscribe',
      name: builtinNames.subscribe,
      description: 'com_agents_subscribe_info',
    });
  }

  if (inputs.showMemory) {
    items.push({
      kind: 'builtin',
      id: AgentCapabilities.memory,
      iconKey: 'memory',
      name: builtinNames.memory,
      description: 'com_agents_memory_info',
    });
  }

  if (inputs.permissions.mcp) {
    const mcpItems: McpItem[] = [];
    for (const [name, server] of inputs.mcpServersMap) {
      /** Consume-only servers are provided to chat by the deployment and can't
       * be attached to an agent, so they never belong in the catalog. */
      if (server.consumeOnly === true) {
        continue;
      }
      mcpItems.push({
        kind: 'mcp',
        id: name,
        name: server.metadata?.name || name,
        description: server.metadata?.description ?? '',
        iconKey: 'mcp',
        server,
        toolCount: server.tools?.length ?? 0,
        status: server.isConfigured === false ? 'needs_setup' : undefined,
      });
    }
    mcpItems.sort((a, b) => compareMCPServerNames(a.name, a.id, b.name, b.id));
    items.push(...mcpItems);
  }

  if (enabled.has(AgentCapabilities.tools)) {
    for (const plugin of inputs.regularTools) {
      if (plugin.pluginKey === 'ask_user_question') {
        continue; // surfaced as a builtin above — don't double-list as a plugin
      }
      items.push({
        kind: 'tool',
        id: plugin.pluginKey,
        name: plugin.name ?? plugin.pluginKey,
        description: plugin.description ?? '',
        iconKey: 'tool',
        plugin,
        status: pluginNeedsAuth(plugin) ? 'needs_setup' : undefined,
      });
    }
  }

  if (inputs.permissions.skills) {
    items.push(...buildSkillItems(inputs.skills, inputs.currentUserId));
  }

  for (const action of inputs.actions) {
    items.push({
      kind: 'action',
      id: action.action_id,
      name: action.metadata?.domain ?? action.action_id,
      description: '',
      iconKey: 'action',
      action,
      endpointCount: countEndpoints(action.settings),
    });
  }

  return items;
}

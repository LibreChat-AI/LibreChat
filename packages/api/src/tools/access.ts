import {
  Tools,
  Constants,
  isActionTool,
  READ_ARTIFACT,
  ARTIFACT_GUIDE,
  LIST_ARTIFACTS,
  CREATE_ARTIFACT,
  UPDATE_ARTIFACT,
  INSPECT_ARTIFACT,
  EToolResources,
  CREATE_SCHEDULE,
  LIST_SCHEDULES,
  CANCEL_SCHEDULE,
  SUBSCRIBE,
  UNSUBSCRIBE,
  FIND_SUBSCRIPTIONS,
  AgentCapabilities,
} from 'librechat-data-provider';
import { toolkitParent } from './toolkits/mapping';

/**
 * What a tool gives a run of the person who asks:
 * - `shared`: nothing that only they can see. Tools that write for them check who reads the answer.
 * - `own`: what only they can see, such as their agents, or what they made in other chats.
 * - `keys`: a key they saved, unless the operator set one.
 * - `code`: a computer they connected or a lasting workspace, by the settings of the agent.
 * - `withheld`: their own things too, and a run that others can read is never offered it.
 */
export type ToolAccess = 'shared' | 'own' | 'keys' | 'code' | 'withheld';

/** Every name the app itself gives a tool or a group of them. A new one does not compile without. */
const builtIn: Record<Tools | EToolResources | AgentCapabilities, ToolAccess> = {
  execute_code: 'code',
  web_search: 'keys',
  agent_builder: 'own',
  artifact_tools: 'own',
  memory: 'withheld',
  /** Without the skills that only the person has: see `loadSkillAccess`. */
  skills: 'shared',
  skill: 'shared',
  schedule: 'shared',
  subscribe: 'shared',
  file_search: 'shared',
  code_interpreter: 'shared',
  retrieval: 'shared',
  function: 'shared',
  ui_resources: 'shared',
  read_file: 'shared',
  bash_tool: 'code',
  image_edit: 'shared',
  context: 'shared',
  ocr: 'shared',
  ask_user_question: 'shared',
  hide_sequential_outputs: 'shared',
  programmatic_tools: 'shared',
  end_after_tools: 'shared',
  deferred_tools: 'shared',
  stateful_code_sessions: 'shared',
  artifacts: 'shared',
  subagents: 'shared',
  subagent_graphs: 'shared',
  actions: 'shared',
  tools: 'shared',
  chain: 'shared',
  run_in_background: 'shared',
  tool_intents: 'shared',
  /** A value a person saved is opened only on their own computer, and that is asked about. */
  secrets: 'shared',
};

const named: Record<string, ToolAccess> = {
  google: 'keys',
  wolfram: 'keys',
  open_weather: 'keys',
  traversaal_search: 'keys',
  tavily_search_results_json: 'keys',
  flux: 'keys',
  'stable-diffusion': 'keys',
  'azure-ai-search': 'keys',
  image_gen_oai: 'keys',
  gemini_image_gen: 'keys',
  calculator: 'shared',
  github_compare: 'shared',
  list_agents: 'own',
  get_agent: 'own',
  create_agent: 'own',
  update_agent: 'own',
  [CREATE_ARTIFACT]: 'own',
  [UPDATE_ARTIFACT]: 'own',
  [READ_ARTIFACT]: 'own',
  [LIST_ARTIFACTS]: 'own',
  [INSPECT_ARTIFACT]: 'own',
  [ARTIFACT_GUIDE]: 'own',
  start_session: 'withheld',
  send_message: 'withheld',
  set_memory: 'withheld',
  delete_memory: 'withheld',
  tool_search: 'shared',
  check_background_task: 'shared',
  subagent: 'shared',
  watch: 'shared',
  unwatch: 'shared',
  list_run_files: 'shared',
  publish_artifact: 'shared',
  run_tools_with_code: 'code',
  run_tools_with_bash: 'code',
  create_file: 'code',
  edit_file: 'code',
  search_workspace: 'code',
  list_workspace_files: 'code',
  create_worktree: 'code',
  remove_worktree: 'code',
  [CREATE_SCHEDULE]: 'shared',
  [LIST_SCHEDULES]: 'shared',
  [CANCEL_SCHEDULE]: 'shared',
  [SUBSCRIBE]: 'shared',
  [UNSUBSCRIBE]: 'shared',
  [FIND_SUBSCRIPTIONS]: 'shared',
  /** Retired tools that a saved agent can still name. Nothing is loaded for them. */
  'azure-cognitive-search': 'shared',
  browser: 'shared',
  CodeBrew: 'shared',
  codeinterpreter: 'shared',
  codesherpa_tools: 'shared',
  'dall-e': 'shared',
  dalle: 'shared',
  e2b_code_interpreter: 'shared',
  serpapi: 'shared',
  'web-browser': 'shared',
  youtube: 'shared',
  zapier: 'shared',
};

export const toolAccess: ReadonlyMap<string, ToolAccess> = new Map(
  Object.entries({ ...named, ...builtIn }),
);

/**
 * What a tool of the app gives a run, by the name an agent lists it with. A tool of a toolkit counts
 * as the toolkit, and one that is not in the list above counts as the person's own. Tools of MCP
 * servers and actions depend on their settings instead and are not for this function.
 */
export function getToolAccess(name: string): ToolAccess {
  return toolAccess.get(name) ?? toolAccess.get(toolkitParent[name] ?? '') ?? 'own';
}

/** Whether a tool belongs to an MCP server or an action rather than to the app. */
export function isExternalTool(tool: {
  name: string;
  serverName?: string;
  mcp?: boolean;
}): boolean {
  return (
    tool.mcp === true ||
    tool.serverName != null ||
    isActionTool(tool.name) ||
    tool.name.includes(Constants.mcp_delimiter)
  );
}

/**
 * Whether any of the tools set up for an agent is one that only a private run may have. Saved keys,
 * code, MCP servers and actions are asked about where they are used.
 */
export function hasOwnTools(tools: Array<Parameters<typeof isExternalTool>[0]>): boolean {
  return tools.some((tool) => {
    if (isExternalTool(tool)) return false;
    const given = getToolAccess(tool.name);
    return given === 'own' || given === 'withheld';
  });
}

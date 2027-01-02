import {
  Constants,
  LIST_SCHEDULES,
  CREATE_SCHEDULE,
  CANCEL_SCHEDULE,
  SUBSCRIBE,
  UNSUBSCRIBE,
  FIND_SUBSCRIPTIONS,
  splitToolCallName,
} from 'librechat-data-provider';

/**
 * Shared tool-name parsing + friendly-label mapping used by the main
 * tool-call UI and the subagent ticker. Centralized so the MCP
 * delimiter (`<tool>_mcp_<server>`) and native-tool short names read
 * consistently in every surface that renders tool lifecycle.
 */

/** Translation keys for the friendly names of built-in native tools. */
export type ToolFriendlyNameKey =
  | 'com_ui_tool_name_code'
  | 'com_ui_background_tasks'
  | 'com_ui_tool_name_web_search'
  | 'com_ui_tool_name_save_files'
  | 'com_ui_tool_name_a2a_step'
  | 'com_ui_tool_name_image_gen'
  | 'com_ui_tool_name_image_edit'
  | 'com_ui_tool_name_file_search'
  | 'com_ui_tool_name_code_analysis'
  | 'com_ui_tool_name_ask_user_question'
  | 'com_ui_tool_name_create_file'
  | 'com_ui_tool_name_set_memory'
  | 'com_ui_tool_name_edit_file'
  | 'com_ui_tool_name_delete_memory'
  | 'com_ui_skill'
  | 'com_ui_tool_name_create_artifact'
  | 'com_ui_tool_name_update_artifact'
  | 'com_ui_tool_name_read_artifact'
  | 'com_ui_tool_name_list_artifacts'
  | 'com_ui_tool_name_inspect_artifact'
  | 'com_ui_tool_name_artifact_guide'
  | 'com_ui_tool_name_create_schedule'
  | 'com_ui_tool_name_list_schedules'
  | 'com_ui_tool_name_cancel_schedule'
  | 'com_ui_tool_name_find_subscriptions'
  | 'com_ui_tool_name_subscribe'
  | 'com_ui_tool_name_unsubscribe'
  | 'com_ui_tool_name_read_file';

let toolFriendlyNameKeys: Readonly<Record<string, ToolFriendlyNameKey>> | undefined;

/** Native tool id → translation key for a user-readable short name, built on first use. */
export function getToolFriendlyNameKeys(): Readonly<Record<string, ToolFriendlyNameKey>> {
  toolFriendlyNameKeys ??= {
    a2a_files: 'com_ui_tool_name_save_files',
    a2a_step: 'com_ui_tool_name_a2a_step',
    execute_code: 'com_ui_tool_name_code',
    run_tools_with_code: 'com_ui_tool_name_code',
    run_tools_with_bash: 'com_ui_tool_name_code',
    bash_tool: 'com_ui_tool_name_code',
    [Constants.CHECK_BACKGROUND_TASK]: 'com_ui_background_tasks',
    web_search: 'com_ui_tool_name_web_search',
    image_gen_oai: 'com_ui_tool_name_image_gen',
    image_edit_oai: 'com_ui_tool_name_image_edit',
    gemini_image_gen: 'com_ui_tool_name_image_gen',
    file_search: 'com_ui_tool_name_file_search',
    code_interpreter: 'com_ui_tool_name_code_analysis',
    retrieval: 'com_ui_tool_name_file_search',
    ask_user_question: 'com_ui_tool_name_ask_user_question',
    create_file: 'com_ui_tool_name_create_file',
    set_memory: 'com_ui_tool_name_set_memory',
    edit_file: 'com_ui_tool_name_edit_file',
    delete_memory: 'com_ui_tool_name_delete_memory',
    skill: 'com_ui_skill',
    read_file: 'com_ui_tool_name_read_file',
    create_artifact: 'com_ui_tool_name_create_artifact',
    update_artifact: 'com_ui_tool_name_update_artifact',
    read_artifact: 'com_ui_tool_name_read_artifact',
    list_artifacts: 'com_ui_tool_name_list_artifacts',
    inspect_artifact: 'com_ui_tool_name_inspect_artifact',
    artifact_guide: 'com_ui_tool_name_artifact_guide',
    [CREATE_SCHEDULE]: 'com_ui_tool_name_create_schedule',
    [LIST_SCHEDULES]: 'com_ui_tool_name_list_schedules',
    [CANCEL_SCHEDULE]: 'com_ui_tool_name_cancel_schedule',
    [FIND_SUBSCRIPTIONS]: 'com_ui_tool_name_find_subscriptions',
    [SUBSCRIBE]: 'com_ui_tool_name_subscribe',
    [UNSUBSCRIBE]: 'com_ui_tool_name_unsubscribe',
  };
  return toolFriendlyNameKeys;
}

export interface ParsedToolName {
  /** Original tool id (unchanged). */
  raw: string;
  /** MCP server name when the tool follows `<tool>_mcp_<server>`, else `''`. */
  mcpServer: string;
  /** Tool-specific name — the `<tool>` half of an MCP id, or the raw
   *  name for native tools. Useful as the "action" label shown in a
   *  code-style badge next to the server name. */
  toolName: string;
  /** Translation key for a user-friendly display name, when the raw
   *  name matches a built-in native tool (web_search, execute_code, …).
   *  Absent for MCP tools and unknown names. */
  friendlyKey?: ToolFriendlyNameKey;
}

/** The host's words for one tool, in the reader's language. */
export type ToolLabel = {
  /** What the tool is about, as in "Preparing …" or "Failed: …". */
  name: string;
  /** Said while the call runs, such as "Reading the forecast". */
  running: string;
  /** Said once it has run, such as "Read the forecast". */
  completed: string;
};

/** Finds the host's words for a tool by its full id, `<tool>_mcp_<server>`. */
export type FindToolLabel = (rawName: string) => ToolLabel | undefined;

/**
 * Split an incoming tool id into its constituent parts:
 *
 *   - `search_code_mcp_github` → `{ mcpServer: 'github', toolName: 'search_code' }`
 *   - `web_search`             → `{ mcpServer: '', toolName: 'web_search', friendlyKey: 'com_ui_tool_name_web_search' }`
 *   - `some_custom_tool`       → `{ mcpServer: '', toolName: 'some_custom_tool' }`
 */
export function parseToolName(
  rawName: string,
  knownServerNames?: readonly string[],
): ParsedToolName {
  if (rawName.includes(Constants.mcp_delimiter)) {
    const [toolName, mcpServer = ''] = splitToolCallName(rawName, knownServerNames);
    return { raw: rawName, mcpServer, toolName };
  }
  const keys = getToolFriendlyNameKeys();
  /** A model can make up any name, and one like `toString` is on every object. */
  const friendlyKey = Object.prototype.hasOwnProperty.call(keys, rawName)
    ? keys[rawName]
    : undefined;
  return {
    raw: rawName,
    mcpServer: '',
    toolName: rawName,
    ...(friendlyKey ? { friendlyKey } : {}),
  };
}

/** A tool by its own name, with the connection it comes from where it has one. Two connections can
 *  each have a tool of the same name. */
export function toolAndConnection(rawName: string): string {
  const { toolName, mcpServer } = parseToolName(rawName);
  return mcpServer ? `${toolName} (${mcpServer})` : toolName;
}

/**
 * Resolve a tool id to a single user-facing short label. Pure string —
 * use `parseToolName` directly when you need structured parts (e.g. to
 * render a code-style badge for the tool name next to the server).
 *
 *   - MCP tool  → server name (keeps the header summary short)
 *   - Native   → localized friendly name from {@link getToolFriendlyNameKeys}
 *   - Unknown  → raw name
 */
export function getToolDisplayLabel(
  rawName: string,
  localize: (key: ToolFriendlyNameKey) => string,
  knownServerNames?: readonly string[],
): string {
  const parsed = parseToolName(rawName, knownServerNames);
  if (parsed.mcpServer) return parsed.mcpServer;
  if (parsed.friendlyKey) return localize(parsed.friendlyKey);
  return parsed.toolName;
}

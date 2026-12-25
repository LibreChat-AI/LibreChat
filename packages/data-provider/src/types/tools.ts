import type { OpenAPIV3 } from 'openapi-types';
import type { TAutomationLimits } from '../config';

export type Schema = OpenAPIV3.SchemaObject & { description?: string };
export type Reference = OpenAPIV3.ReferenceObject & { description?: string };

export enum Tools {
  execute_code = 'execute_code',
  code_interpreter = 'code_interpreter',
  file_search = 'file_search',
  web_search = 'web_search',
  retrieval = 'retrieval',
  function = 'function',
  memory = 'memory',
  ui_resources = 'ui_resources',
  skill = 'skill',
  read_file = 'read_file',
  bash_tool = 'bash_tool',
}

export enum EToolResources {
  code_interpreter = 'code_interpreter',
  execute_code = 'execute_code',
  file_search = 'file_search',
  image_edit = 'image_edit',
  context = 'context',
  ocr = 'ocr',
}

/** Resources supported by agent file uploads and resource deletion. */
const agentToolResources = new Set<string>([
  EToolResources.execute_code,
  EToolResources.file_search,
  EToolResources.image_edit,
  EToolResources.context,
  EToolResources.ocr,
]);

export function isAgentToolResourceKey(value: unknown): value is EToolResources {
  return typeof value === 'string' && agentToolResources.has(value);
}

export type Tool = {
  [type: string]: Tools;
};

export type FunctionTool = {
  type: Tools;
  function?: {
    description: string;
    name: string;
    parameters: Record<string, unknown>;
    strict?: boolean;
    additionalProperties?: boolean; // must be false if strict is true https://platform.openai.com/docs/guides/structured-outputs/some-type-specific-keywords-are-not-yet-supported
  };
};

/**
 * Specifies who can invoke a tool.
 * - 'direct': LLM can call directly
 * - 'code_execution': Only callable via programmatic tool calling (PTC)
 */
export type AllowedCaller = 'direct' | 'code_execution';

export const AGENT_TOOL_APPROVAL_MODES = ['ask', 'allow', 'chat', 'always'] as const;
export type AgentToolApprovalMode = (typeof AGENT_TOOL_APPROVAL_MODES)[number];

export type ToolApprovalAuthKind = 'oauth' | 'other';

export interface ToolApprovalGrantBinding {
  instanceName: string;
  /** SDK child execution identity; never part of remembered consent scope. */
  executionScope?: string;
  serverName?: string;
  /** Effective MCP authentication path; server-owned. Unset retains legacy OAuth checks. */
  authKind?: ToolApprovalAuthKind;
  /** Server-only OAuth authorization generation, not renewable token bytes. */
  oauthEpoch?: string | null;
  agentId: string;
  toolName: string;
  binding: string;
  scope: 'once' | 'chat' | 'always';
  revocation?: string;
  /** Existing consent at review capture; server-only compare-and-set witness. */
  consentBinding?: string | null;
  canRemember?: boolean;
  unavailable?: 'connection' | 'disabled' | 'storage' | 'background';
}

export interface ToolApprovalGrantScope {
  userId: string;
  tenantId?: string;
  conversationId: string;
}

export interface ToolApprovalGrantStorage {
  getToolApprovalGrants: (
    scope: ToolApprovalGrantScope,
    bindings: readonly ToolApprovalGrantBinding[],
  ) => Promise<
    Array<{
      binding: string;
      approved: boolean;
      revocation?: string;
      oauthEpoch?: string | null;
      consentBinding?: string | null;
    }>
  >;
  rememberToolApprovalGrants: (
    scope: ToolApprovalGrantScope,
    grants: readonly ToolApprovalGrantBinding[],
  ) => Promise<void>;
  resetToolApprovalGrants: (userId: string, agentId: string, toolName?: string) => Promise<void>;
}

/**
 * Per-tool configuration options stored at the agent level.
 * Keyed by tool_id (e.g., "search_mcp_github").
 */
export type ToolOptions = {
  /** Unset inherits the administrator policy. */
  approval_mode?: AgentToolApprovalMode;
  /** Changing a mode invalidates previously remembered approvals. */
  approval_revision?: string;
  /**
   * If true, the tool uses deferred loading (discoverable via tool search).
   * @default false
   */
  defer_loading?: boolean;
  /**
   * Specifies who can invoke this tool.
   * - 'direct': LLM can call directly (default behavior)
   * - 'code_execution': Only callable via PTC sandbox
   * @default ['direct']
   */
  allowed_callers?: AllowedCaller[];
  /**
   * If true (and the `run_in_background` capability is enabled), the tool's
   * schema gains a `run_in_background` boolean so the model can dispatch the
   * call detached and poll its result via `check_background_task`.
   * @default false
   */
  run_in_background?: boolean;
  /**
   * If true (and the `tool_intents` capability is enabled), the tool's schema
   * gains an `intent` string as its FIRST property — one model-authored
   * sentence per call, rendered as the call's live status label. Native host
   * tools default on while the capability is enabled; `false` opts one out.
   * @default false
   */
  describe_intent?: boolean;
  /** Set on a capability whose tools make automations, such as `schedule`. */
  limits?: TAutomationLimits;
};

/**
 * Map of tool_id to its configuration options.
 * Used to customize tool behavior per agent.
 */
export type AgentToolOptions = Record<string, ToolOptions>;

export const actionDelimiter = '_action_';
export const actionDomainSeparator = '---';
/** Mirrors `Constants.mcp_delimiter`; duplicated here to avoid a circular import from `config.ts`. */
const mcpDelimiter = '_mcp_';

/**
 * Checks whether a tool name is an OpenAPI action tool.
 *
 * Action format: `operationId_action_normalizedDomain`
 * MCP format:    `toolName_mcp_serverName`
 *
 * Cross-delimiter collision: an MCP tool like `get_action_mcp_srv` contains
 * `_action_` as a false positive. Guarded by checking whether `_mcp_` appears
 * after `_action_`. In the collision case the `_mcp_` suffix always follows
 * `_action_`; in a valid action tool whose operationId contains `_mcp_`, the
 * `_mcp_` precedes `_action_`.
 *
 * Theoretical limitation: a non-RFC-compliant domain containing literal
 * underscores that form `_mcp_` (e.g. `api_mcp_internal.com`) would produce
 * a false negative. RFC 952/1123 prohibit underscores in hostnames, so this
 * is not expected in practice.
 */
export function isActionTool(toolName: string): boolean {
  const actionIdx = toolName.indexOf(actionDelimiter);
  if (actionIdx < 0) {
    return false;
  }
  const mcpIdx = toolName.indexOf(mcpDelimiter);
  return mcpIdx < 0 || mcpIdx < actionIdx;
}

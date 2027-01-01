import { AgentCapabilities, ArtifactModes } from 'librechat-data-provider';
import type {
  AgentModelParameters,
  AgentSubagentsConfig,
  AgentToolOptions,
  SupportContact,
  AgentProvider,
  MemoryScope,
  MemoryAccess,
  SkillsScope,
  StatefulCodeEnvironment,
  SdkRuntimeBinding,
  GraphEdge,
  Agent,
  AgentInstructionsPrompt,
  RestrictedAgentInstructionsPrompt,
} from 'librechat-data-provider';
import type { OptionWithIcon, ExtendedFile } from './types';

export type TAgentOption = OptionWithIcon &
  Agent & {
    knowledge_files?: Array<[string, ExtendedFile]>;
    context_files?: Array<[string, ExtendedFile]>;
    code_files?: Array<[string, ExtendedFile]>;
    _id?: string;
  };

export type TAgentCapabilities = {
  [AgentCapabilities.web_search]: boolean;
  [AgentCapabilities.file_search]: boolean;
  [AgentCapabilities.execute_code]: boolean;
  [AgentCapabilities.memory]?: boolean;
  [AgentCapabilities.end_after_tools]?: boolean;
  [AgentCapabilities.hide_sequential_outputs]?: boolean;
  [AgentCapabilities.stateful_code_sessions]?: boolean;
};

export type AgentForm = {
  agent?: TAgentOption;
  id: string;
  name: string | null;
  description: string | null;
  instructions: string | null;
  /** Whether instructions come from the inline editor or a linked native prompt group. */
  instructionsSource: 'inline' | 'prompt';
  /** The linked prompt group revision, or the restricted stub when the editor cannot view it. */
  instructionsPrompt: AgentInstructionsPrompt | RestrictedAgentInstructionsPrompt | null;
  model: string | null;
  model_parameters: AgentModelParameters;
  /** What the agent runs on in place of the model, if anything. */
  sdk_runtime?: SdkRuntimeBinding | null;
  tools?: string[];
  /** Per-tool configuration options (deferred loading, allowed callers, etc.) */
  tool_options?: AgentToolOptions;
  skills?: string[];
  skills_enabled?: boolean;
  skill_authoring_enabled?: boolean;
  text_only?: boolean;
  allow_parameter_overrides?: boolean | null;
  allow_caller_instructions?: boolean | null;
  visuals?: boolean | null;
  custom_visuals?: boolean | null;
  skills_scope?: SkillsScope;
  /** Memory partition: 'agent' isolates memories per (user, agent); default shared pool */
  memory_scope?: MemoryScope;
  /** What the agent does with memories when it cannot change them; unset until chosen */
  memory_access?: MemoryAccess | null;
  /** Sharing scope for stateful Code API workspaces. */
  stateful_code_environment?: StatefulCodeEnvironment;
  /** Operator-configured managed or attached execution environment. */
  code_environment_id?: string | null;
  code_environment_ids?: string[];
  code_workspace_id?: string;
  code_additional_workspace_ids?: string[];
  repositoryInstructions?: 'prefer' | 'defer' | 'off';
  /** Git authorship applied to sandboxed commands for this agent. */
  git_identity?: Agent['git_identity'];
  provider?: AgentProvider | OptionWithIcon;
  /** @deprecated Use edges instead */
  agent_ids?: string[];
  edges?: GraphEdge[];
  subagents?: AgentSubagentsConfig;
  [AgentCapabilities.artifacts]?: ArtifactModes | '';
  recursion_limit?: number;
  support_contact?: SupportContact;
  conversation_starters?: string[];
  /** Unsent starter text; builder-only, never sent to the API. */
  conversation_starter_draft?: string;
  category: string;
  // Avatar management fields
  avatar_file?: File | null;
  avatar_preview?: string | null;
  avatar_action?: 'upload' | 'reset' | null;
} & TAgentCapabilities;

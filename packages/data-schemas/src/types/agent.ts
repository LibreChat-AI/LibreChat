import { Document, Types } from 'mongoose';
import type {
  GraphEdge,
  MemoryScope,
  MemoryAccess,
  SkillsScope,
  AgentToolOptions,
  AgentToolResources,
  AgentSubagentsConfig,
  AgentGitIdentity,
  AgentInstructionsPrompt,
  SdkRuntimeBinding,
} from 'librechat-data-provider';
import type { AgentPlugin } from 'librechat-data-provider';

export interface ISupportContact {
  name?: string;
  email?: string;
}

export interface AgentMCPGrant {
  name: string;
  source: 'user' | 'config';
  dbId?: string;
}

export interface IAgent extends Omit<Document, 'model'> {
  id: string;
  name?: string;
  description?: string;
  instructions?: string;
  avatar?: {
    filepath: string;
    source: string;
  };
  provider: string;
  sdk_runtime?: SdkRuntimeBinding | null;
  model: string;
  model_parameters?: Record<string, unknown>;
  artifacts?: string;
  access_level?: number;
  recursion_limit?: number;
  tools?: string[];
  skills?: string[];
  skills_enabled?: boolean;
  skill_authoring_enabled?: boolean;
  skills_scope?: SkillsScope;
  plugins?: AgentPlugin[];
  tool_kwargs?: Array<unknown>;
  actions?: string[];
  author: Types.ObjectId;
  authorName?: string;
  hide_sequential_outputs?: boolean;
  end_after_tools?: boolean;
  text_only?: boolean;
  allow_parameter_overrides?: boolean | null;
  allow_caller_instructions?: boolean | null;
  visuals?: boolean | null;
  custom_visuals?: boolean | null;
  stateful_code_sessions?: boolean;
  stateful_code_environment?: 'user' | 'agent-user' | 'conversation';
  code_environment_id?: string;
  code_environment_ids?: string[];
  code_workspace_id?: string;
  code_additional_workspace_ids?: string[];
  repositoryInstructions?: 'prefer' | 'defer' | 'off';
  git_identity?: AgentGitIdentity | null;
  /** Replaces inline instructions with a linked prompt group revision. */
  instructionsPrompt?: AgentInstructionsPrompt | null;
  /** @deprecated Use edges instead */
  agent_ids?: string[];
  edges?: GraphEdge[];
  conversation_starters?: string[];
  tool_resources?: AgentToolResources;
  versions?: Omit<IAgent, 'versions'>[];
  category: string;
  support_contact?: ISupportContact;
  is_promoted?: boolean;
  /** MCP server names extracted from tools for efficient querying */
  mcpServerNames?: string[];
  mcpServerGrants?: AgentMCPGrant[];
  /** Marketplace copies only: the listing it came from and whether a takedown disabled it. */
  marketplace?: { listingId: Types.ObjectId; disabled?: boolean };
  /** Per-tool configuration (defer_loading, allowed_callers, run_in_background, describe_intent) */
  tool_options?: AgentToolOptions;
  /** The tools and MCP servers that use a secret of this agent. Kept by the secrets' own methods. */
  secret_tools?: string[];
  /** Subagent spawning configuration — isolated-context child agents. */
  subagents?: AgentSubagentsConfig;
  /** Memory partition: 'agent' isolates memories per (user, agent); default shared pool */
  memory_scope?: MemoryScope;
  memory_access?: MemoryAccess | null;
  /** Internal popularity counter; unselected unless a query asks for it, and never returned. */
  favoriteCount?: number;
  /** When the counter last rose; unselected, and never returned. */
  favoriteRaisedAt?: Date;
  tenantId?: string;
}

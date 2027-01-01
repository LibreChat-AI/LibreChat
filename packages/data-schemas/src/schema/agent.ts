import { Schema } from 'mongoose';
import { SkillsScope } from 'librechat-data-provider';
import type { IAgent } from '~/types';

const agentSchema: Schema<IAgent> = new Schema<IAgent>(
  {
    id: {
      type: String,
      required: true,
    },
    name: {
      type: String,
    },
    description: {
      type: String,
    },
    instructions: {
      type: String,
    },
    avatar: {
      type: Schema.Types.Mixed,
      default: undefined,
    },
    provider: {
      type: String,
      required: true,
    },
    sdk_runtime: {
      type: new Schema(
        {
          id: { type: String, required: true },
          protocolVersion: { type: Number, enum: [1], required: true },
        },
        { _id: false },
      ),
      default: undefined,
    },
    model: {
      type: String,
      required: true,
    },
    model_parameters: {
      type: Object,
    },
    artifacts: {
      type: String,
    },
    access_level: {
      type: Number,
    },
    recursion_limit: {
      type: Number,
    },
    tools: {
      type: [String],
      default: undefined,
    },
    skills: {
      type: [String],
      default: undefined,
    },
    skills_enabled: {
      type: Boolean,
      default: undefined,
    },
    skill_authoring_enabled: {
      type: Boolean,
      default: undefined,
    },
    skills_scope: {
      type: String,
      enum: Object.values(SkillsScope),
      default: undefined,
    },
    plugins: {
      type: [
        {
          _id: false,
          id: { type: String, required: true },
          version: { type: Number, required: true },
        },
      ],
      default: undefined,
    },
    tool_kwargs: {
      type: [{ type: Schema.Types.Mixed }],
    },
    actions: {
      type: [String],
      default: undefined,
    },
    author: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    authorName: {
      type: String,
      default: undefined,
    },
    hide_sequential_outputs: {
      type: Boolean,
    },
    end_after_tools: {
      type: Boolean,
    },
    text_only: {
      type: Boolean,
    },
    allow_parameter_overrides: {
      type: Boolean,
    },
    allow_caller_instructions: {
      type: Boolean,
    },
    visuals: {
      type: Boolean,
    },
    custom_visuals: {
      type: Boolean,
    },
    stateful_code_sessions: {
      type: Boolean,
    },
    stateful_code_environment: {
      type: String,
      enum: ['user', 'agent-user', 'conversation'],
    },
    code_environment_id: {
      type: String,
    },
    code_workspace_id: { type: String },
    code_additional_workspace_ids: { type: [String], default: undefined },
    code_environment_ids: { type: [String], default: undefined },
    repositoryInstructions: { type: String, enum: ['prefer', 'defer', 'off'] },
    instructionsPrompt: {
      type: new Schema(
        {
          source: { type: String, enum: ['native', 'langfuse'], required: true },
          groupId: { type: String, required: true },
          selection: {
            type: new Schema(
              {
                type: { type: String, enum: ['production', 'exact'], required: true },
                promptId: { type: String },
                version: { type: Number },
              },
              { _id: false },
            ),
            required: true,
          },
        },
        { _id: false },
      ),
      default: undefined,
    },
    git_identity: {
      type: new Schema(
        {
          name: { type: String, required: true },
          email: { type: String, required: true },
        },
        { _id: false },
      ),
      default: undefined,
    },
    /** @deprecated Use edges instead */
    agent_ids: {
      type: [String],
    },
    edges: {
      type: [{ type: Schema.Types.Mixed }],
      default: [],
    },
    conversation_starters: {
      type: [String],
      default: [],
    },
    tool_resources: {
      type: Schema.Types.Mixed,
      default: {},
    },
    versions: {
      type: [Schema.Types.Mixed],
      default: [],
    },
    category: {
      type: String,
      trim: true,
      index: true,
      default: 'general',
    },
    support_contact: {
      type: Schema.Types.Mixed,
      default: undefined,
    },
    is_promoted: {
      type: Boolean,
      default: false,
      index: true,
    },
    /** MCP server names extracted from tools for efficient querying */
    mcpServerNames: {
      type: [String],
      default: [],
    },
    mcpServerGrants: {
      type: [
        new Schema(
          {
            name: { type: String, required: true },
            source: { type: String, enum: ['user', 'config'], required: true },
            dbId: String,
          },
          { _id: false },
        ),
      ],
      default: undefined,
    },
    /** Per-tool configuration (defer_loading, allowed_callers, run_in_background, describe_intent) */
    tool_options: {
      type: Schema.Types.Mixed,
      default: undefined,
    },
    /** Subagent spawning configuration — isolated-context child agents. */
    subagents: {
      type: Schema.Types.Mixed,
      default: undefined,
    },
    /** Memory partition: 'agent' isolates memories per (user, agent); default shared pool */
    memory_scope: {
      type: String,
      enum: ['user', 'agent'],
      default: undefined,
    },
    /** What the agent does with a person's memories: 'read' or 'none'; unset, the entry point decides */
    memory_access: {
      type: String,
      enum: ['read', 'none', null],
      default: undefined,
    },
    /**
     * The tools and MCP servers that use a secret of this agent. Written only with the secrets
     * themselves, never from a request. Whoever has the agent knows from it, without a read, that
     * such a tool must not use another key.
     */
    secret_tools: {
      type: [String],
      default: undefined,
    },
    /**
     * Distinct users of this agent's tenant whose favourites name it, kept in step by the
     * favourites write paths and repaired by `backfillAgentFavoriteCounts`. Only the popular
     * marketplace sort reads it, so it is never selected by default and never reaches a response.
     * The write paths increment it without a floor, so it can sit below zero between two changes
     * that finish out of order; the sort counts from the users while it does.
     *
     * No schema default: an agent that lacks the counter has not been counted, and a whole-document
     * write (such as the rollback after a lost code environment reference) must not invent a zero
     * for it. `createAgent` starts a new agent at 0 explicitly.
     */
    favoriteCount: {
      type: Number,
      select: false,
    },
    /** When `favoriteCount` last rose. The popular walk re-serves what rose since its previous page. */
    favoriteRaisedAt: {
      type: Date,
      select: false,
    },
    /** Set on a Marketplace copy; `disabled` is a takedown that chat honors at load. */
    marketplace: {
      type: new Schema(
        {
          listingId: { type: Schema.Types.ObjectId, required: true },
          disabled: { type: Boolean, default: false },
        },
        { _id: false },
      ),
      default: undefined,
    },
    tenantId: {
      type: String,
      index: true,
    },
  },
  {
    timestamps: true,
  },
);

agentSchema.index({ id: 1, tenantId: 1 }, { unique: true });
agentSchema.index({ mcpServerNames: 1, tenantId: 1 });
agentSchema.index({ 'tool_resources.file_search.file_ids': 1, tenantId: 1 });
agentSchema.index({ updatedAt: -1, _id: 1 });
agentSchema.index({ tenantId: 1, updatedAt: -1, _id: 1 });
// Supports newest and oldest scans; oldest reverses the complete key pattern.
agentSchema.index({ createdAt: -1, _id: 1 });
agentSchema.index({ tenantId: 1, createdAt: -1, _id: 1 });
// Serves the popular sort: favourite count descending, `_id` ascending within a count.
agentSchema.index({ favoriteCount: -1, _id: 1 });
agentSchema.index({ tenantId: 1, favoriteCount: -1, _id: 1 });
// Only agents that were ever favourited carry the field, so the index stays small.
agentSchema.index(
  { favoriteRaisedAt: 1 },
  { partialFilterExpression: { favoriteRaisedAt: { $exists: true } } },
);
agentSchema.index(
  { tenantId: 1, favoriteRaisedAt: 1 },
  { partialFilterExpression: { favoriteRaisedAt: { $exists: true } } },
);
agentSchema.index({ 'edges.to': 1 });
/** Few agents have plugins, and the servers a person has are looked up through them. */
agentSchema.index(
  { 'plugins.id': 1 },
  { partialFilterExpression: { 'plugins.id': { $exists: true } } },
);
/** Takedown finds a listing's copies by id order. */
agentSchema.index(
  { 'marketplace.listingId': 1, _id: 1 },
  { partialFilterExpression: { 'marketplace.listingId': { $exists: true } } },
);
/** Reference checks before code environment removal match either field; each `$or` branch needs its own index. */
agentSchema.index(
  { code_environment_id: 1 },
  {
    name: 'agent_code_environment_id',
    partialFilterExpression: { code_environment_id: { $exists: true } },
  },
);
agentSchema.index(
  { code_environment_ids: 1 },
  {
    name: 'agent_code_environment_ids',
    partialFilterExpression: { code_environment_ids: { $exists: true } },
  },
);

// Bounded candidate pages for owner-scoped session inspection.
agentSchema.index({ tenantId: 1, _id: -1 });

export default agentSchema;

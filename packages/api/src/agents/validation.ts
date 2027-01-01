import { z } from 'zod';
import { isDeepStrictEqual } from 'node:util';
import { isValidObjectIdString } from '@librechat/data-schemas';
import {
  CODE_WORKSPACE_ID_PATTERN,
  FileSources,
  MAX_ADDITIONAL_CODE_WORKSPACES,
  MAX_AGENT_CODE_ENVIRONMENT_CHOICES,
  MemoryScope,
  MemoryAccess,
  SkillsScope,
  getMaxSubagents,
  agentGitIdentitySchema,
  automationLimitsSchema,
  resolveModelCatalogKey,
  ViolationTypes,
  ErrorTypes,
  MAX_SUBAGENT_GRAPH_NODES,
  graphSubagentSchema,
  sdkRuntimeBindingSchema,
  getSubagentGraphMemberCount,
} from 'librechat-data-provider';
import type {
  Agent,
  AgentGitIdentity,
  TModelsConfig,
  AgentSubagentsConfig,
  AgentInstructionsPrompt,
} from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { Request, Response } from 'express';
import { createBlockedAddressError, isEndpointBlocked } from '~/endpoints/address';
import { isEndpointWithheld } from '~/endpoints/config/availability';
import { getToolOptionsLimitError } from './options';
import { AgentModelPolicyError } from './errors';
import { resolveSdkAgentBinding } from './sdk';

/**
 * Permissive Request alias used by {@link validateAgentModel}. Accepts either
 * the default Express `Request` or the project-specific `ServerRequest`
 * (see `~/types/http`), whose `params` type is widened to `unknown`.
 */
type LooseRequest = Request<unknown, unknown, unknown> & { config?: AppConfig };

/** A string enum schema over the literal union `T`. */
type EnumOf<T extends string> = z.ZodEnum<{ [K in T]: K }>;

/** An optional field whose empty string parses as `undefined`. */
type BlankAsUndefined<T extends z.ZodType> = z.ZodOptional<
  z.ZodPipe<z.ZodOptional<T>, z.ZodTransform<z.output<T> | undefined, z.output<T> | undefined>>
>;

const agentCodeWorkspaceIdSchema: z.ZodUnion<readonly [z.ZodLiteral<''>, z.ZodString]> = z.union([
  z.literal(''),
  z.string().regex(CODE_WORKSPACE_ID_PATTERN),
]);

const agentAdditionalWorkspaceIdsSchema: z.ZodArray<z.ZodString> = z
  .array(z.string().regex(CODE_WORKSPACE_ID_PATTERN))
  .max(MAX_ADDITIONAL_CODE_WORKSPACES)
  .refine((ids) => new Set(ids).size === ids.length, 'Additional workspace IDs must be unique');

/** Avatar schema shared between create and update */
export const agentAvatarSchema: z.ZodObject<{
  filepath: z.ZodString;
  source: z.ZodString;
}> = z.object({
  filepath: z.string(),
  source: z.string(),
});

type AgentAvatar = { filepath: string; source: string };

const REMOTE_AVATAR_SOURCES = new Set<string>([
  FileSources.s3,
  FileSources.azure_blob,
  FileSources.cloudfront,
  FileSources.firebase,
]);

/** Drops non-http(s) remote avatars (such as rewritten `/images/` paths) on create so copied agents succeed without a picture. */
const createAgentAvatarSchema: z.ZodType<AgentAvatar | undefined, AgentAvatar> = agentAvatarSchema
  .transform((avatar) =>
    REMOTE_AVATAR_SOURCES.has(avatar.source) && !/^https?:\/\//i.test(avatar.filepath)
      ? undefined
      : avatar,
  )
  .pipe(agentAvatarSchema.optional());

/** Persisted resource schema. Full file records are populated only after database authorization. */
export const agentBaseResourceSchema: z.ZodObject<{
  file_ids: z.ZodOptional<z.ZodArray<z.ZodString>>;
}> = z.object({
  file_ids: z.array(z.string()).optional(),
});

/** File resource schema extends base with vector_store_ids. */
export const agentFileResourceSchema: z.ZodObject<{
  file_ids: z.ZodOptional<z.ZodArray<z.ZodString>>;
  vector_store_ids: z.ZodOptional<z.ZodArray<z.ZodString>>;
}> = agentBaseResourceSchema.extend({
  vector_store_ids: z.array(z.string()).optional(),
});

/** Persisted tool resources accepted by Agent create and update APIs. */
export const agentToolResourcesSchema: z.ZodOptional<
  z.ZodObject<{
    image_edit: z.ZodOptional<typeof agentBaseResourceSchema>;
    execute_code: z.ZodOptional<typeof agentBaseResourceSchema>;
    file_search: z.ZodOptional<typeof agentFileResourceSchema>;
    context: z.ZodOptional<typeof agentBaseResourceSchema>;
    ocr: z.ZodOptional<typeof agentBaseResourceSchema>;
  }>
> = z
  .object({
    image_edit: agentBaseResourceSchema.optional(),
    execute_code: agentBaseResourceSchema.optional(),
    file_search: agentFileResourceSchema.optional(),
    context: agentBaseResourceSchema.optional(),
    /** @deprecated Use context instead */
    ocr: agentBaseResourceSchema.optional(),
  })
  .optional();

/** Support contact schema for agent */
export const agentSupportContactSchema: z.ZodOptional<
  z.ZodObject<{
    name: z.ZodOptional<z.ZodString>;
    email: z.ZodOptional<z.ZodUnion<readonly [z.ZodLiteral<''>, z.ZodString]>>;
  }>
> = z
  .object({
    name: z.string().optional(),
    email: z.union([z.literal(''), z.string().email()]).optional(),
  })
  .optional();

/** Graph edge schema for agent handoffs */
export const graphEdgeSchema: z.ZodObject<{
  from: z.ZodUnion<readonly [z.ZodString, z.ZodArray<z.ZodString>]>;
  to: z.ZodUnion<readonly [z.ZodString, z.ZodArray<z.ZodString>]>;
  description: BlankAsUndefined<z.ZodString>;
  edgeType: z.ZodOptional<EnumOf<'handoff' | 'direct'>>;
  prompt: BlankAsUndefined<z.ZodUnion<readonly [z.ZodString, z.ZodFunction]>>;
  excludeResults: z.ZodOptional<z.ZodBoolean>;
  promptKey: BlankAsUndefined<z.ZodString>;
}> = z.object({
  from: z.union([z.string(), z.array(z.string())]),
  to: z.union([z.string(), z.array(z.string())]),
  description: z
    .string()
    .optional()
    .transform((v) => (v === '' ? undefined : v))
    .optional(),
  edgeType: z.enum(['handoff', 'direct']).optional(),
  prompt: z
    .union([z.string(), z.function()])
    .optional()
    .transform((v) => (v === '' ? undefined : v))
    .optional(),
  excludeResults: z.boolean().optional(),
  promptKey: z
    .string()
    .optional()
    .transform((v) => (v === '' ? undefined : v))
    .optional(),
});

/** Per-tool options schema (defer_loading, allowed_callers, run_in_background, describe_intent) */
export const toolOptionsSchema: z.ZodObject<{
  defer_loading: z.ZodOptional<z.ZodBoolean>;
  allowed_callers: z.ZodOptional<z.ZodArray<EnumOf<'direct' | 'code_execution'>>>;
  run_in_background: z.ZodOptional<z.ZodBoolean>;
  describe_intent: z.ZodOptional<z.ZodBoolean>;
  approval_mode: z.ZodOptional<EnumOf<'ask' | 'allow' | 'chat' | 'always'>>;
  approval_revision: z.ZodOptional<z.ZodString>;
  limits: z.ZodOptional<typeof automationLimitsSchema>;
}> = z.object({
  defer_loading: z.boolean().optional(),
  allowed_callers: z.array(z.enum(['direct', 'code_execution'])).optional(),
  run_in_background: z.boolean().optional(),
  describe_intent: z.boolean().optional(),
  approval_mode: z.enum(['ask', 'allow', 'chat', 'always']).optional(),
  approval_revision: z.string().uuid().optional(),
  limits: automationLimitsSchema.optional(),
});

/** Agent tool options - map of tool_id to tool options */
export const agentToolOptionsSchema: z.ZodOptional<
  z.ZodRecord<z.ZodString, typeof toolOptionsSchema>
> = z
  .record(z.string(), toolOptionsSchema)
  .superRefine((options, ctx) => {
    const message = getToolOptionsLimitError(options);
    if (message) ctx.addIssue({ code: z.ZodIssueCode.custom, message });
  })
  .optional();

/**
 * Subagent spawning configuration for an agent. `agent_ids` and `graphs` are
 * capped at the effective subagents limit (10 by default, configurable via
 * `endpoints.agents.maxSubagents`) so a crafted API request cannot trigger
 * hundreds of `processAgent` calls (DB lookup + permission check + tool
 * loading). The UI enforces the same cap, so legitimate payloads never hit
 * the bound.
 */
export const agentSubagentsSchema: z.ZodOptional<z.ZodType<AgentSubagentsConfig>> = z
  .object({
    enabled: z.boolean().optional(),
    graphsEnabled: z.boolean().optional(),
    allowSelf: z.boolean().optional(),
    shareFiles: z.boolean().optional(),
    agent_ids: z.array(z.string()).optional(),
    graphs: z.array(graphSubagentSchema).optional(),
  })
  .superRefine((subagents, ctx) => {
    const maxSubagents = getMaxSubagents();
    if ((subagents.agent_ids?.length ?? 0) > maxSubagents) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['agent_ids'],
        message: `agent_ids must contain at most ${maxSubagents} item(s)`,
      });
    }
    if ((subagents.graphs?.length ?? 0) > maxSubagents) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['graphs'],
        message: `graphs must contain at most ${maxSubagents} item(s)`,
      });
    }
    const reservedTypes = new Set(subagents.agent_ids ?? []);
    if (subagents.allowSelf !== false) {
      reservedTypes.add('self');
    }
    for (let graphIndex = 0; graphIndex < (subagents.graphs?.length ?? 0); graphIndex++) {
      const graph = subagents.graphs?.[graphIndex];
      if (!graph) {
        continue;
      }
      if (reservedTypes.has(graph.type)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['graphs', graphIndex, 'type'],
          message: 'Graph subagent types must be unique across all spawn targets',
        });
      }
      reservedTypes.add(graph.type);
    }
    if (getSubagentGraphMemberCount(subagents) > MAX_SUBAGENT_GRAPH_NODES) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Subagent configuration exceeds the maximum of ${MAX_SUBAGENT_GRAPH_NODES} unique agents`,
      });
    }
  })
  .optional();

/** Unchanged subagent settings need neither a fresh grant nor a write. */
export function omitUnchangedSubagents(
  update: { subagents?: AgentSubagentsConfig },
  stored: AgentSubagentsConfig | undefined,
): void {
  if (update.subagents == null || stored == null) {
    return;
  }
  if (isDeepStrictEqual(update.subagents, stored)) {
    delete update.subagents;
  }
}

/** Base agent schema with all common fields */
const agentCodeEnvironmentIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);
const agentCodeEnvironmentIdsSchema: z.ZodArray<z.ZodString> = z
  .array(agentCodeEnvironmentIdSchema)
  .max(MAX_AGENT_CODE_ENVIRONMENT_CHOICES);
const agentGitIdentityUpdateSchema: z.ZodType<AgentGitIdentity | null | undefined> =
  agentGitIdentitySchema.nullable();

/** A 24-character hexadecimal Mongo ObjectId string. */
const objectIdStringSchema = z.string().refine(isValidObjectIdString);

const nativeInstructionsPromptSelectionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('production') }).strict(),
  z.object({ type: z.literal('exact'), promptId: objectIdStringSchema }).strict(),
]);

const langfuseInstructionsPromptSelectionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('production') }).strict(),
  z
    .object({
      type: z.literal('exact'),
      version: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    })
    .strict(),
]);

/** Links an agent's instructions to a native LibreChat prompt group revision. */
const nativeAgentInstructionsPromptSchema = z
  .object({
    source: z.literal('native'),
    groupId: objectIdStringSchema,
    selection: nativeInstructionsPromptSelectionSchema,
  })
  .strict();

const langfuseAgentInstructionsPromptSchema = z
  .object({
    source: z.literal('langfuse'),
    groupId: objectIdStringSchema,
    selection: langfuseInstructionsPromptSelectionSchema,
  })
  .strict();

export const agentInstructionsPromptSchema: z.ZodType<AgentInstructionsPrompt> =
  z.discriminatedUnion('source', [
    nativeAgentInstructionsPromptSchema,
    langfuseAgentInstructionsPromptSchema,
  ]);

/** Shared field schema: `.nullable().optional()` per contract, `null` removes the link. */
const agentInstructionsPromptFieldSchema: z.ZodOptional<
  z.ZodNullable<typeof agentInstructionsPromptSchema>
> = agentInstructionsPromptSchema.nullable().optional();

const agentPluginSchema: z.ZodObject<{ id: z.ZodString; version: z.ZodNumber }> = z
  .object({ id: z.string().min(1).max(64), version: z.number().int().min(1) })
  .strict();

const agentPluginsSchema: z.ZodArray<typeof agentPluginSchema> = z
  .array(agentPluginSchema)
  .refine((plugins) => new Set(plugins.map(({ id }) => id)).size === plugins.length, {
    message: 'An agent has each plugin once',
  });

/** Fields shared by the agent create and update schemas. */
type AgentBaseShape = {
  name: z.ZodOptional<z.ZodNullable<z.ZodString>>;
  description: z.ZodOptional<z.ZodNullable<z.ZodString>>;
  instructions: z.ZodOptional<z.ZodNullable<z.ZodString>>;
  instructionsPrompt: typeof agentInstructionsPromptFieldSchema;
  avatar: z.ZodOptional<z.ZodNullable<typeof agentAvatarSchema>>;
  model_parameters: z.ZodOptional<z.ZodRecord<z.ZodString, z.ZodUnknown>>;
  tools: z.ZodOptional<z.ZodArray<z.ZodString>>;
  skills: z.ZodOptional<z.ZodArray<z.ZodString>>;
  skills_enabled: z.ZodOptional<z.ZodBoolean>;
  skill_authoring_enabled: z.ZodOptional<z.ZodBoolean>;
  skills_scope: z.ZodOptional<z.ZodEnum<typeof SkillsScope>>;
  plugins: z.ZodOptional<typeof agentPluginsSchema>;
  text_only: z.ZodOptional<z.ZodBoolean>;
  allow_parameter_overrides: z.ZodOptional<z.ZodNullable<z.ZodBoolean>>;
  allow_caller_instructions: z.ZodOptional<z.ZodNullable<z.ZodBoolean>>;
  visuals: z.ZodOptional<z.ZodNullable<z.ZodBoolean>>;
  custom_visuals: z.ZodOptional<z.ZodNullable<z.ZodBoolean>>;
  memory_scope: z.ZodOptional<z.ZodEnum<typeof MemoryScope>>;
  memory_access: z.ZodOptional<z.ZodNullable<z.ZodEnum<typeof MemoryAccess>>>;
  /** @deprecated Use edges instead */
  agent_ids: z.ZodOptional<z.ZodArray<z.ZodString>>;
  edges: z.ZodOptional<z.ZodArray<typeof graphEdgeSchema>>;
  end_after_tools: z.ZodOptional<z.ZodBoolean>;
  hide_sequential_outputs: z.ZodOptional<z.ZodBoolean>;
  stateful_code_sessions: z.ZodOptional<z.ZodBoolean>;
  stateful_code_environment: z.ZodOptional<EnumOf<'user' | 'agent-user' | 'conversation'>>;
  code_environment_id: z.ZodOptional<z.ZodString>;
  code_environment_ids: z.ZodOptional<typeof agentCodeEnvironmentIdsSchema>;
  code_workspace_id: z.ZodOptional<typeof agentCodeWorkspaceIdSchema>;
  code_additional_workspace_ids: z.ZodOptional<typeof agentAdditionalWorkspaceIdsSchema>;
  repositoryInstructions: z.ZodOptional<EnumOf<'prefer' | 'defer' | 'off'>>;
  git_identity: typeof agentGitIdentitySchema;
  sdk_runtime: z.ZodOptional<z.ZodNullable<typeof sdkRuntimeBindingSchema>>;
  artifacts: z.ZodOptional<z.ZodString>;
  recursion_limit: z.ZodOptional<z.ZodNumber>;
  conversation_starters: z.ZodOptional<z.ZodArray<z.ZodString>>;
  tool_resources: typeof agentToolResourcesSchema;
  tool_options: typeof agentToolOptionsSchema;
  subagents: typeof agentSubagentsSchema;
  support_contact: typeof agentSupportContactSchema;
  category: z.ZodOptional<z.ZodString>;
};

export const agentBaseSchema: z.ZodObject<AgentBaseShape> = z.object({
  sdk_runtime: sdkRuntimeBindingSchema.nullable().optional(),
  name: z.string().nullable().optional(),
  description: z.string().nullable().optional(),
  instructions: z.string().nullable().optional(),
  instructionsPrompt: agentInstructionsPromptFieldSchema,
  avatar: agentAvatarSchema.nullable().optional(),
  model_parameters: z.record(z.string(), z.unknown()).optional(),
  tools: z.array(z.string()).optional(),
  skills: z.array(z.string()).optional(),
  skills_enabled: z.boolean().optional(),
  skill_authoring_enabled: z.boolean().optional(),
  skills_scope: z.nativeEnum(SkillsScope).optional(),
  plugins: agentPluginsSchema.optional(),
  text_only: z.boolean().optional(),
  /** `null` goes back to the default, `CALLER_DEFAULTS`. */
  allow_parameter_overrides: z.boolean().nullable().optional(),
  allow_caller_instructions: z.boolean().nullable().optional(),
  visuals: z.boolean().nullable().optional(),
  custom_visuals: z.boolean().nullable().optional(),
  memory_scope: z.nativeEnum(MemoryScope).optional(),
  /** `null` goes back to what the entry point does. */
  memory_access: z.nativeEnum(MemoryAccess).nullable().optional(),
  /** @deprecated Use edges instead */
  agent_ids: z.array(z.string()).optional(),
  edges: z.array(graphEdgeSchema).optional(),
  end_after_tools: z.boolean().optional(),
  hide_sequential_outputs: z.boolean().optional(),
  stateful_code_sessions: z.boolean().optional(),
  stateful_code_environment: z.enum(['user', 'agent-user', 'conversation']).optional(),
  code_environment_id: agentCodeEnvironmentIdSchema.optional(),
  code_environment_ids: agentCodeEnvironmentIdsSchema.optional(),
  code_workspace_id: agentCodeWorkspaceIdSchema.optional(),
  code_additional_workspace_ids: agentAdditionalWorkspaceIdsSchema.optional(),
  repositoryInstructions: z.enum(['prefer', 'defer', 'off']).optional(),
  git_identity: agentGitIdentitySchema,
  artifacts: z.string().optional(),
  recursion_limit: z.number().optional(),
  conversation_starters: z.array(z.string()).optional(),
  tool_resources: agentToolResourcesSchema,
  tool_options: agentToolOptionsSchema,
  subagents: agentSubagentsSchema,
  support_contact: agentSupportContactSchema,
  category: z.string().optional(),
});

/** Create schema extends base with required fields for creation */
export const agentCreateSchema: z.ZodObject<
  Omit<AgentBaseShape, 'avatar' | 'tools'> & {
    avatar: z.ZodOptional<z.ZodNullable<typeof createAgentAvatarSchema>>;
    provider: z.ZodString;
    model: z.ZodNullable<z.ZodString>;
    tools: z.ZodDefault<z.ZodOptional<z.ZodArray<z.ZodString>>>;
  }
> = agentBaseSchema.extend({
  avatar: createAgentAvatarSchema.nullable().optional(),
  provider: z.string().min(1),
  model: z.string().min(1).nullable(),
  tools: z.array(z.string()).optional().default([]),
});

/** Update schema extends base with all fields optional and additional update-only fields */
export const agentUpdateSchema: z.ZodObject<
  Omit<AgentBaseShape, 'avatar' | 'code_environment_id' | 'git_identity' | 'recursion_limit'> & {
    avatar: z.ZodOptional<z.ZodUnion<readonly [typeof agentAvatarSchema, z.ZodNull]>>;
    code_environment_id: z.ZodOptional<z.ZodNullable<z.ZodString>>;
    recursion_limit: z.ZodOptional<z.ZodNullable<z.ZodNumber>>;
    git_identity: typeof agentGitIdentityUpdateSchema;
    provider: z.ZodOptional<z.ZodString>;
    model: z.ZodOptional<z.ZodNullable<z.ZodString>>;
  }
> = agentBaseSchema.extend({
  avatar: z.union([agentAvatarSchema, z.null()]).optional(),
  code_environment_id: agentCodeEnvironmentIdSchema.nullable().optional(),
  recursion_limit: z.number().nullable().optional(),
  code_workspace_id: agentCodeWorkspaceIdSchema.optional(),
  code_additional_workspace_ids: agentAdditionalWorkspaceIdsSchema.optional(),
  repositoryInstructions: z.enum(['prefer', 'defer', 'off']).optional(),
  git_identity: agentGitIdentityUpdateSchema,
  provider: z.string().min(1).optional(),
  model: z.string().min(1).nullable().optional(),
});

/** Logs a violation against the caller of a request; it may store a ban and end the sessions. */
export type ViolationLogger = (
  req: LooseRequest,
  res: Response,
  type: string,
  details: Record<string, unknown>,
  score?: number | string,
) => Promise<void>;

/** Records a violation for the caller of a run. The route binds it over its own request. */
export type ReportViolation = (
  type: string,
  details: Record<string, unknown>,
  score?: number | string,
) => Promise<void>;

/** Binds a violation logger to the request it was found in, so a run needs neither. */
export function bindViolationReporter(
  req: LooseRequest,
  res: Response,
  logViolation: ViolationLogger,
): ReportViolation {
  return (type, details, score) => logViolation(req, res, type, details, score);
}

export interface ValidateAgentModelParams {
  config?: AppConfig | null;
  agent: Agent;
  /** The user's role, which decides whether they may use what the agent is bound to. */
  role?: string;
  /**
   * Loads the model catalog entry for an endpoint. Only the agent's own provider is requested,
   * so a request never loads the model lists of endpoints none of its agents use.
   */
  getEndpointModels: (endpoint: string) => Promise<TModelsConfig>;
  reportViolation?: ReportViolation;
}

interface ValidateAgentModelResult {
  isValid: boolean;
  error?: {
    message: string;
  };
}

/**
 * Whether the agent runs on a remote A2A agent that this role may use, so that its stored model
 * never runs. Throws when what it is bound to is gone or refused: the model is no way around that.
 */
function runsOnA2A({
  agent,
  config,
  role,
}: Pick<ValidateAgentModelParams, 'agent' | 'config' | 'role'>): boolean {
  return resolveSdkAgentBinding([agent], config?.endpoints?.agents, role)?.a2a != null;
}

/**
 * Validates an agent's model against the available models configuration.
 * This is a non-middleware version of validateModel that can be used
 * in service initialization flows.
 *
 * @param params - Validation parameters
 * @returns Object indicating whether the model is valid and any error details
 */
export async function validateAgentModel(
  params: ValidateAgentModelParams,
): Promise<ValidateAgentModelResult> {
  const { config, agent, getEndpointModels, reportViolation } = params;
  if (runsOnA2A(params)) return { isValid: true };
  return checkAgentModel(agent, getEndpointModels, {
    config,
    onMismatch: async () => {
      const { ILLEGAL_MODEL_REQ_SCORE: score = 1 } = process.env ?? {};
      const type = ViolationTypes.ILLEGAL_MODEL_REQUEST;
      await reportViolation?.(type, { type, model: agent.model, endpoint: agent.provider }, score);
    },
  });
}

async function checkAgentModel(
  agent: Agent,
  getEndpointModels: ValidateAgentModelParams['getEndpointModels'],
  options: { config?: AppConfig | null; onMismatch?: () => Promise<void> } = {},
): Promise<ValidateAgentModelResult> {
  const { model, provider: endpoint } = agent;

  if (!model) {
    return {
      isValid: false,
      error: {
        message: `{ "type": "${ErrorTypes.MISSING_MODEL}", "info": "${endpoint}" }`,
      },
    };
  }

  const modelsConfig = await getEndpointModels(endpoint);
  if (!modelsConfig) {
    return {
      isValid: false,
      error: {
        message: `{ "type": "${ErrorTypes.MODELS_NOT_LOADED}" }`,
      },
    };
  }

  const catalogKey = resolveModelCatalogKey(endpoint, modelsConfig);
  const availableModels = modelsConfig[catalogKey];
  if (!availableModels) {
    return {
      isValid: false,
      error: {
        message: `{ "type": "${ErrorTypes.ENDPOINT_MODELS_NOT_LOADED}", "info": "${endpoint}" }`,
      },
    };
  }

  const validModel = !!availableModels.find((availableModel) => availableModel === model);

  if (validModel) {
    return { isValid: true };
  }

  /** A filter-managed endpoint serving no models is unavailable, not being asked for an illegal
   *  model: a violation would penalize the owner of a stored agent naming an endpoint that no
   *  longer serves it. */
  if (isEndpointWithheld(options.config, catalogKey, availableModels)) {
    return {
      isValid: false,
      error: {
        message: `{ "type": "${ErrorTypes.ENDPOINT_MODELS_NOT_LOADED}", "info": "${endpoint}" }`,
      },
    };
  }

  if (await isEndpointBlocked(options.config, catalogKey)) {
    return { isValid: false, error: { message: createBlockedAddressError().message } };
  }

  await options.onMismatch?.();

  return {
    isValid: false,
    error: {
      message: `{ "type": "${ViolationTypes.ILLEGAL_MODEL_REQUEST}", "info": "${endpoint}|${model}" }`,
    },
  };
}

/** Enforces the primary remote agent's model policy before provider initialization. */
export async function assertAgentModelAllowed({
  getEndpointModels,
  ...params
}: Omit<ValidateAgentModelParams, 'reportViolation'>): Promise<void> {
  if (runsOnA2A(params)) return;
  const { agent } = params;
  const result = await checkAgentModel(agent, getEndpointModels);
  if (!result.isValid) {
    throw new AgentModelPolicyError();
  }
}

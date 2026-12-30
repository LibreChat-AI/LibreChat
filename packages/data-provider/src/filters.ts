import { z } from 'zod';

export const FILTER_PII_STARTER_PATTERNS = [
  'sk_prefix',
  'bearer_header',
  'api_key_header',
] as const;

/** Ready-made patterns that work only where a filter names them. Omitting the list leaves them off. */
export const FILTER_PII_READY_PATTERNS = [
  'email_address',
  'phone_international',
  'phone_north_america',
  'payment_card',
  'iban',
  'us_ssn',
  'private_key',
  'aws_access_key',
  'github_token',
  'slack_token',
  'json_web_token',
] as const;

export type FilterPiiReadyPattern = (typeof FILTER_PII_READY_PATTERNS)[number];

export const FILTER_PII_CATEGORIES = [
  'email',
  'phone',
  'name',
  'payment_card',
  'bank_account',
  'government_id',
  'credential',
  'custom',
] as const;

/** The types a redaction marker can have, such as `EMAIL` in `[EMAIL_1]`, as a regex alternation. */
export const PII_MARKER_TYPES: string = FILTER_PII_CATEGORIES.map((category) =>
  category.toUpperCase(),
).join('|');

/** Source of a regex for a stored redaction marker. Its one group is the message's revision. */
export const PRIVATE_TEXT_MARKER = `\\[(?:${PII_MARKER_TYPES})_\\d+_([a-f0-9]{32})\\]`;

export const MAX_PII_PATTERNS_PER_SOURCE = 256;
export const MAX_PII_PATTERN_LENGTH = 512;
export const MAX_PII_PATTERN_ID_LENGTH = 256;
export const MAX_PII_PATTERN_LABEL_LENGTH = 512;
export const MAX_PII_CUSTOM_REGEX_CHARACTERS = 8_192;
export const MAX_PII_CUSTOM_REGEX_INSTRUCTIONS = 8_192;
export const MAX_PII_CUSTOM_PATTERNS_TOTAL = 256;

const MAX_PII_REGEX_SIZE_CACHE_ENTRIES = 512;

export interface PiiRegexMetrics {
  readonly programSize: number;
  readonly matchesEmpty: boolean;
}

const PII_REGEX_METRICS_CACHE = new Map<string, PiiRegexMetrics | null>();

/** Measures a pattern in the runtime engine's instructions, or returns null when it cannot compile. */
export type PiiRegexProgramSizer = (pattern: string) => number | PiiRegexMetrics | null;

/**
 * The runtime engine (RE2) lives with the server, which registers it at startup: importing it
 * here put the engine in every browser bundle, although only the server validates these patterns.
 * Until one is registered every custom pattern is rejected, so a process that forgot to register
 * fails its config load loudly instead of accepting patterns the runtime cannot run.
 */
let piiRegexProgramSizer: PiiRegexProgramSizer = () => null;

export function setPiiRegexProgramSizer(sizer: PiiRegexProgramSizer): void {
  piiRegexProgramSizer = sizer;
  PII_REGEX_METRICS_CACHE.clear();
}

function readPiiRegexMetrics(pattern: string): PiiRegexMetrics | null {
  if (PII_REGEX_METRICS_CACHE.has(pattern)) {
    return PII_REGEX_METRICS_CACHE.get(pattern) ?? null;
  }
  const candidate = piiRegexProgramSizer(pattern);
  let metrics: PiiRegexMetrics | null = null;
  if (typeof candidate === 'number') {
    if (Number.isSafeInteger(candidate) && candidate > 0) {
      metrics = { programSize: candidate, matchesEmpty: false };
    }
  } else if (
    candidate != null &&
    typeof candidate === 'object' &&
    Number.isSafeInteger(candidate.programSize) &&
    candidate.programSize > 0 &&
    typeof candidate.matchesEmpty === 'boolean'
  ) {
    metrics = { programSize: candidate.programSize, matchesEmpty: candidate.matchesEmpty };
  }
  if (PII_REGEX_METRICS_CACHE.size >= MAX_PII_REGEX_SIZE_CACHE_ENTRIES) {
    PII_REGEX_METRICS_CACHE.clear();
  }
  PII_REGEX_METRICS_CACHE.set(pattern, metrics);
  return metrics;
}

export function getPiiRegexProgramSize(pattern: string): number | null {
  return readPiiRegexMetrics(pattern)?.programSize ?? null;
}

export function canPiiRegexMatchEmpty(pattern: string): boolean {
  return readPiiRegexMetrics(pattern)?.matchesEmpty === true;
}

export const MESSAGE_FILTER_FIELDS = [
  'name',
  'text',
  'summary',
  'quote',
  'answer',
  'decision_response',
  'decision_reason',
  'content_part',
  'attachment_reference',
  'assembled_context',
] as const;

export const HITL_MESSAGE_FILTER_FIELDS = [
  'answer',
  'decision_response',
  'decision_reason',
] as const;

const REQUEST_ONLY_MESSAGE_FILTER_FIELDS = new Set<string>(HITL_MESSAGE_FILTER_FIELDS);

/** Message fields structurally recoverable without exact semantic provenance. */
export const STORED_MESSAGE_FILTER_FIELDS = MESSAGE_FILTER_FIELDS.filter(
  (field) => !REQUEST_ONLY_MESSAGE_FILTER_FIELDS.has(field),
);

export const PROMPT_FILTER_FIELDS = [
  'name',
  'description',
  'oneliner',
  'category',
  'command',
  'text',
  'preset_text',
  'system',
  'context',
  'instructions',
  'additional_instructions',
  'greeting',
  'example_input',
  'example_output',
] as const;

export const AGENT_INSTRUCTION_FILTER_FIELDS = [
  'name',
  'category',
  'description',
  'instructions',
  'additional_instructions',
  'edge_description',
  'edge_prompt',
  'edge_prompt_key',
  'artifacts',
  'support_contact_name',
  'support_contact_email',
] as const;

export const CONVERSATION_STARTER_FILTER_FIELDS = ['text'] as const;
export const CONVERSATION_TITLE_FILTER_FIELDS = ['title'] as const;
export const FEEDBACK_FILTER_FIELDS = ['text'] as const;

export const SKILL_FILTER_FIELDS = [
  'name',
  'display_title',
  'description',
  'category',
  'frontmatter',
  'instructions',
  'imported_text',
  'file_name',
  'file_text',
] as const;

export const MEMORY_FILTER_FIELDS = ['key', 'value', 'summary'] as const;

export const FILE_FILTER_FIELDS = [
  'name',
  'content',
  'extracted_text',
  'transcript',
  'uri',
] as const;

export const TOOL_ARGUMENT_FILTER_FIELDS = ['name', 'arguments', 'output'] as const;

export const MODEL_PARAMETER_FILTER_FIELDS = [
  'stop',
  'request_fields',
  'response_format',
  'metadata',
] as const;

export const ACTION_METADATA_FILTER_FIELDS = [
  'raw_spec',
  'domain',
  'privacy_policy_url',
  'authorization_type',
  'custom_auth_header',
  'authorization_content_type',
  'authorization_url',
  'client_url',
  'scope',
  'token_exchange_method',
  'api_key',
  'oauth_client_id',
  'oauth_client_secret',
] as const;

export const messageFilterFieldSchema = z.enum(MESSAGE_FILTER_FIELDS);
export const promptFilterFieldSchema = z.enum(PROMPT_FILTER_FIELDS);
export const agentInstructionFilterFieldSchema = z.enum(AGENT_INSTRUCTION_FILTER_FIELDS);
export const conversationStarterFilterFieldSchema = z.enum(CONVERSATION_STARTER_FILTER_FIELDS);
export const conversationTitleFilterFieldSchema = z.enum(CONVERSATION_TITLE_FILTER_FIELDS);
export const feedbackFilterFieldSchema = z.enum(FEEDBACK_FILTER_FIELDS);
export const skillFilterFieldSchema = z.enum(SKILL_FILTER_FIELDS);
export const memoryFilterFieldSchema = z.enum(MEMORY_FILTER_FIELDS);
export const fileFilterFieldSchema = z.enum(FILE_FILTER_FIELDS);
export const toolArgumentFilterFieldSchema = z.enum(TOOL_ARGUMENT_FILTER_FIELDS);
export const modelParameterFilterFieldSchema = z.enum(MODEL_PARAMETER_FILTER_FIELDS);
export const filterPiiStarterPatternSchema = z.enum([
  ...FILTER_PII_STARTER_PATTERNS,
  ...FILTER_PII_READY_PATTERNS,
]);
export const filterPiiActionSchema = z.enum(['block', 'audit', 'redact']);
export const filterPiiCategorySchema = z.enum(FILTER_PII_CATEGORIES);
export const DEFAULT_PII_REDACTION_MAX_CHARACTERS = 65_536;
export const DEFAULT_PII_REDACTION_MAX_MATCHES = 256;
export const actionMetadataFilterFieldSchema = z.enum(ACTION_METADATA_FILTER_FIELDS);
export const unattributedAssistantContentSchema = z.enum(['model_output', 'inspect']);
export type UnattributedAssistantContent = z.infer<typeof unattributedAssistantContentSchema>;

export type MessageFilterField = z.infer<typeof messageFilterFieldSchema>;
export type PromptFilterField = z.infer<typeof promptFilterFieldSchema>;
export type AgentInstructionFilterField = z.infer<typeof agentInstructionFilterFieldSchema>;
export type ConversationStarterFilterField = z.infer<typeof conversationStarterFilterFieldSchema>;
export type ConversationTitleFilterField = z.infer<typeof conversationTitleFilterFieldSchema>;
export type FeedbackFilterField = z.infer<typeof feedbackFilterFieldSchema>;
export type SkillFilterField = z.infer<typeof skillFilterFieldSchema>;
export type MemoryFilterField = z.infer<typeof memoryFilterFieldSchema>;
export type FileFilterField = z.infer<typeof fileFilterFieldSchema>;
export type ToolArgumentFilterField = z.infer<typeof toolArgumentFilterFieldSchema>;
export type ModelParameterFilterField = z.infer<typeof modelParameterFilterFieldSchema>;
export type ActionMetadataFilterField = z.infer<typeof actionMetadataFilterFieldSchema>;
export type FilterPiiAction = z.infer<typeof filterPiiActionSchema>;
export type FilterPiiCategory = z.infer<typeof filterPiiCategorySchema>;

export const userSubmittedMessageFieldPathSchema = z
  .object({
    path: z.string().startsWith('/').max(2048),
    field: z.enum(HITL_MESSAGE_FILTER_FIELDS),
  })
  .strict();

export type UserSubmittedMessageFieldPath = z.infer<typeof userSubmittedMessageFieldPathSchema>;

type PiiPatternSelection = {
  readonly starterPatterns?: readonly unknown[];
  readonly customPatterns?: readonly unknown[];
};

type PiiFieldSelection = PiiPatternSelection & {
  readonly fields?: readonly string[];
};

const UNINSPECTABLE_FILE_FIELDS = new Set<FileFilterField>([
  'content',
  'extracted_text',
  'transcript',
]);

/**
 * An omitted starter selection enables the starter patterns. An explicit
 * empty selection disables it, so a source is active only when custom rules
 * remain. This mirrors the documented filter semantics without compiling
 * regular expressions.
 */
export function hasActivePiiPatterns(config: PiiPatternSelection | null | undefined): boolean {
  return (
    config != null &&
    (config.starterPatterns == null ||
      config.starterPatterns.length > 0 ||
      (config.customPatterns?.length ?? 0) > 0)
  );
}

/** Returns whether an active PII rule can inspect at least one candidate field. */
export function hasActivePiiFields(
  config: PiiFieldSelection | null | undefined,
  candidates: readonly string[],
): boolean {
  return (
    hasActivePiiPatterns(config) &&
    (config?.fields == null || candidates.some((field) => config.fields?.includes(field)))
  );
}

/**
 * Returns whether a parsed source-aware config can enforce any rule. An
 * explicit fail-close file policy remains active even without text patterns.
 */
export function hasActiveFiltersConfig(filters: FiltersConfig | null | undefined): boolean {
  if (filters == null) {
    return false;
  }
  if (filters.messages?.unattributedAssistantContent === 'inspect') {
    return true;
  }
  const sourcePatterns = [
    filters.messages?.pii,
    filters.prompts?.pii,
    filters.agentInstructions?.pii,
    filters.conversationStarters?.pii,
    filters.conversationTitles?.pii,
    filters.feedback?.pii,
    filters.skills?.pii,
    filters.memories?.pii,
    filters.files?.pii,
    filters.toolArguments?.pii,
    filters.modelParameters?.pii,
    filters.actionMetadata?.pii,
  ];
  if (sourcePatterns.some(hasActivePiiPatterns)) {
    return true;
  }
  const filePii = filters.files?.pii;
  return (
    filePii?.uninspectable === 'block' &&
    (filePii.fields == null || filePii.fields.some((field) => UNINSPECTABLE_FILE_FIELDS.has(field)))
  );
}

export const filterPiiRegexSchema = z
  .string()
  .min(1)
  .max(MAX_PII_PATTERN_LENGTH)
  .refine((value) => getPiiRegexProgramSize(value) != null, {
    message: 'Regex must use supported linear-time syntax',
  });

export const filterPiiCustomPatternSchema = z
  .object({
    id: z.string().min(1).max(MAX_PII_PATTERN_ID_LENGTH),
    label: z.string().min(1).max(MAX_PII_PATTERN_LABEL_LENGTH),
    regex: filterPiiRegexSchema,
    category: filterPiiCategorySchema.optional(),
  })
  .strict();

export type FilterPiiCustomPatternConfig = z.infer<typeof filterPiiCustomPatternSchema>;

function createPiiFilterSchema<Field extends z.ZodTypeAny>(fieldSchema: Field) {
  return z
    .object({
      action: filterPiiActionSchema.optional(),
      maxCharacters: z.number().int().positive().max(262_144).optional(),
      maxMatches: z.number().int().positive().max(4_096).optional(),
      fields: z.array(fieldSchema).min(1).max(MAX_PII_PATTERNS_PER_SOURCE).optional(),
      starterPatterns: z
        .array(filterPiiStarterPatternSchema)
        .max(MAX_PII_PATTERNS_PER_SOURCE)
        .optional(),
      customPatterns: z
        .array(filterPiiCustomPatternSchema)
        .max(MAX_PII_PATTERNS_PER_SOURCE)
        .optional(),
    })
    .strict();
}

const outputStarterPatternsSchema = z
  .array(z.enum(FILTER_PII_STARTER_PATTERNS))
  .max(MAX_PII_PATTERNS_PER_SOURCE)
  .optional();

/** First output pilot only supports blocking native assistant text. */
export const assistantTextProtectionSchema = createPiiFilterSchema(messageFilterFieldSchema)
  .omit({ fields: true })
  .extend({
    starterPatterns: outputStarterPatternsSchema,
    action: z.literal('block').optional(),
    timeoutMs: z.number().int().positive().max(300_000),
    batching: z
      .object({
        batchBytes: z.number().int().min(2).max(524_288),
        flushMs: z.number().int().positive().max(300_000),
      })
      .strict()
      .optional(),
  })
  .refine(hasActivePiiPatterns, { message: 'At least one PII pattern must be selected' });

export const toolTextProtectionSchema = createPiiFilterSchema(toolArgumentFilterFieldSchema)
  .omit({ fields: true })
  .extend({
    starterPatterns: outputStarterPatternsSchema,
    action: z.literal('block').optional(),
    timeoutMs: z.number().int().positive().max(300_000),
  })
  .refine(hasActivePiiPatterns, { message: 'At least one PII pattern must be selected' });

export const outputProtectionSchema = z
  .object({
    version: z.literal(1),
    assistantText: assistantTextProtectionSchema.optional(),
    toolText: toolTextProtectionSchema.optional(),
  })
  .strict()
  .refine((policy) => (policy.assistantText == null) !== (policy.toolText == null), {
    message: 'Select exactly one output protection source',
  });

function createSourceFilterSchema<Field extends z.ZodTypeAny>(fieldSchema: Field) {
  return z
    .object({
      pii: createPiiFilterSchema(fieldSchema).optional(),
    })
    .strict();
}

const messageSourceFilterSchema = z
  .object({
    pii: createPiiFilterSchema(messageFilterFieldSchema).optional(),
    unattributedAssistantContent: unattributedAssistantContentSchema.optional(),
  })
  .strict();

const fileSourceFilterSchema = z
  .object({
    pii: createPiiFilterSchema(fileFilterFieldSchema)
      .extend({
        uninspectable: z.enum(['allow', 'block']).optional(),
      })
      .optional(),
  })
  .strict();

export const filtersConfigSchema = z
  .object({
    messages: messageSourceFilterSchema.optional(),
    prompts: createSourceFilterSchema(promptFilterFieldSchema).optional(),
    agentInstructions: createSourceFilterSchema(agentInstructionFilterFieldSchema).optional(),
    conversationStarters: createSourceFilterSchema(conversationStarterFilterFieldSchema).optional(),
    conversationTitles: createSourceFilterSchema(conversationTitleFilterFieldSchema).optional(),
    feedback: createSourceFilterSchema(feedbackFilterFieldSchema).optional(),
    skills: createSourceFilterSchema(skillFilterFieldSchema).optional(),
    memories: createSourceFilterSchema(memoryFilterFieldSchema).optional(),
    files: fileSourceFilterSchema.optional(),
    toolArguments: createSourceFilterSchema(toolArgumentFilterFieldSchema).optional(),
    modelParameters: createSourceFilterSchema(modelParameterFilterFieldSchema).optional(),
    actionMetadata: createSourceFilterSchema(actionMetadataFilterFieldSchema).optional(),
  })
  .strict()
  .superRefine((filters, context) => {
    let customPatterns = 0;
    let regexCharacters = 0;
    let regexInstructions = 0;
    for (const [sourceName, source] of Object.entries(filters)) {
      const pii = source?.pii;
      const patterns = pii?.customPatterns ?? [];
      for (let index = 0; index < patterns.length; index++) {
        const pattern = patterns[index];
        customPatterns++;
        regexCharacters += pattern.regex.length;
        regexInstructions += getPiiRegexProgramSize(pattern.regex) ?? 0;
        if (pii?.action === 'redact' && canPiiRegexMatchEmpty(pattern.regex)) {
          context.addIssue({
            code: z.ZodIssueCode.custom,
            path: [sourceName, 'pii', 'customPatterns', index, 'regex'],
            message: 'Regex must not match an empty string when action is redact',
          });
        }
      }
    }
    if (customPatterns > MAX_PII_CUSTOM_PATTERNS_TOTAL) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: `At most ${MAX_PII_CUSTOM_PATTERNS_TOTAL} custom PII patterns may be configured in total`,
      });
    }
    if (regexCharacters > MAX_PII_CUSTOM_REGEX_CHARACTERS) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Custom PII regexes may contain at most ${MAX_PII_CUSTOM_REGEX_CHARACTERS} characters in total`,
      });
    }
    if (regexInstructions > MAX_PII_CUSTOM_REGEX_INSTRUCTIONS) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Custom PII regexes may compile to at most ${MAX_PII_CUSTOM_REGEX_INSTRUCTIONS} instructions in total`,
      });
    }
  });

export type FiltersConfig = z.infer<typeof filtersConfigSchema>;

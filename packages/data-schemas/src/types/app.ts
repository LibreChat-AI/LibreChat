import type {
  TEndpoint,
  TGoogleEndpoint,
  FileStorage,
  TFileConfig,
  TAzureConfig,
  TCustomConfig,
  TCredentialsConfig,
  TChatProjectsConfig,
  TMemoryConfig,
  EModelEndpoint,
  TVertexAIConfig,
  TAgentsEndpoint,
  CloudFrontConfig,
  TCustomEndpoints,
  TAnthropicEndpoint,
  SummarizationConfig,
  TConversationListConfig,
  TToolCallPreviewsConfig,
  SkillSyncConfig,
  TExhibitsConfig,
  FiltersConfig,
  EXHIBITS_CONFIG_KEY,
} from 'librechat-data-provider';

export type JsonSchemaType = {
  type: 'string' | 'number' | 'integer' | 'float' | 'boolean' | 'array' | 'object';
  enum?: string[];
  items?: JsonSchemaType;
  properties?: Record<string, JsonSchemaType>;
  required?: string[];
  description?: string;
  additionalProperties?: boolean | JsonSchemaType;
};

export type ConvertJsonSchemaToZodOptions = {
  allowEmptyObject?: boolean;
  dropFields?: string[];
  transformOneOfAnyOf?: boolean;
};

export interface FunctionTool {
  type: 'function';
  function: {
    description: string;
    name: string;
    parameters: JsonSchemaType;
  };
}

/**
 * Application configuration object
 * Based on the configuration defined in api/server/services/Config/getAppConfig.js
 */
export interface AppConfig {
  /** Changes whenever the settings this config was built from do; equal settings share one. */
  revision?: string;
  /** The main custom configuration */
  config: Partial<TCustomConfig>;
  /** OCR configuration */
  ocr?: TCustomConfig['ocr'];
  /** File paths configuration */
  paths?: {
    uploads: string;
    imageOutput: string;
    publicPath: string;
    [key: string]: string;
  };
  /** Memory configuration */
  memory?: TMemoryConfig;
  /** Summarization configuration */
  summarization?: SummarizationConfig;
  /** Web search configuration */
  webSearch?: TCustomConfig['webSearch'];
  githubCompare?: TCustomConfig['githubCompare'];
  /** How a selected image area reaches the image tool; unset means `auto` */
  imageEdit?: TCustomConfig['imageEdit'];
  /** Outbound call budgets; unset keys fall back to the server defaults */
  timeouts?: TCustomConfig['timeouts'];
  /** Violation log retention; unset keeps the server default */
  violationLog?: TCustomConfig['violationLog'];
  messages?: TCustomConfig['messages'];
  /** Limits of the visuals in answers. */
  visuals?: TCustomConfig['visuals'];
  /** Bounds on parallel per-request lookups; unset keys fall back to the server defaults */
  concurrency?: TCustomConfig['concurrency'];
  skillDeletion?: {
    finalizationEnabled?: boolean;
    sweepIntervalMs?: number;
    claimLeaseMs?: number;
    batchSize?: number;
    recheckIntervalMs?: number;
  };
  /** Standalone artifact library */
  [EXHIBITS_CONFIG_KEY]?: TExhibitsConfig;
  /** Source-scoped content filter configuration */
  filters?: FiltersConfig;
  /** Message filter configuration (PII and future filter types) */
  messageFilter?: TCustomConfig['messageFilter'];
  /** Langfuse tracing configuration */
  langfuse?: TCustomConfig['langfuse'];
  /** Unified provider integrations configuration */
  integrations?: TCustomConfig['integrations'];
  /** Skill sync configuration */
  skillSync?: SkillSyncConfig;
  /** File storage strategy ('local', 's3', 'firebase', 'azure_blob', 'cloudfront') */
  fileStrategy: FileStorage;
  /** File strategies configuration */
  fileStrategies?: TCustomConfig['fileStrategies'];
  fileTrashRetentionDays?: TCustomConfig['fileTrashRetentionDays'];
  fileTrashWriteConcurrency?: TCustomConfig['fileTrashWriteConcurrency'];
  fileTrashPurgeLeaseHours?: TCustomConfig['fileTrashPurgeLeaseHours'];
  fileTrashPurgeIntervalHours?: TCustomConfig['fileTrashPurgeIntervalHours'];
  fileTrashBatchSize?: TCustomConfig['fileTrashBatchSize'];
  /** Maximum rows an explicitly limited GET /files request may return */
  fileListLimit?: TCustomConfig['fileListLimit'];
  /** Maximum query length accepted by GET /files and GET /files/trash `search` parameters */
  fileSearchMaxLength?: TCustomConfig['fileSearchMaxLength'];
  /** CloudFront CDN configuration */
  cloudfront?: CloudFrontConfig;
  /** Chat Projects limits resolved from the deployment configuration */
  projects?: TChatProjectsConfig;
  /** Registration configurations */
  twoFactor?: TCustomConfig['twoFactor'];
  registration?: TCustomConfig['registration'];
  nameChange?: TCustomConfig['nameChange'];
  /** Stored sign-ins for runs that act for an absent user */
  backgroundSignIn?: TCustomConfig['backgroundSignIn'];
  /** Changing the registered email address */
  emailChange?: TCustomConfig['emailChange'];
  /** Passkey enrollment configuration */
  passkeys?: TCustomConfig['passkeys'];
  /** Actions configurations */
  actions?: TCustomConfig['actions'];
  /** Admin-filtered tools */
  filteredTools?: string[];
  /** Admin-included tools */
  includedTools?: string[];
  /** Image output type configuration */
  imageOutputType: string;
  /** Interface configuration */
  interfaceConfig?: TCustomConfig['interface'];
  /** Turnstile configuration */
  turnstileConfig?: Partial<TCustomConfig['turnstile']>;
  /** Balance configuration */
  balance?: Partial<TCustomConfig['balance']>;
  /** Transactions configuration */
  transactions?: TCustomConfig['transactions'];
  /** Speech configuration */
  speech?: TCustomConfig['speech'];
  /** MCP server configuration */
  mcpConfig?: TCustomConfig['mcpServers'] | null;
  /** MCP settings (domain allowlist, etc.) */
  mcpSettings?: TCustomConfig['mcpSettings'] | null;
  /** Deployment-owned MCP App sandbox transport limits. */
  mcpAppSandbox?: TCustomConfig['mcpAppSandbox'];
  /** File configuration */
  fileConfig?: TFileConfig;
  spreadsheetParsing?: TCustomConfig['spreadsheetParsing'];
  /** Secure image links configuration, enabled unless explicitly disabled */
  secureImageLinks?: TCustomConfig['secureImageLinks'];
  /** Stored user credential write format, `v3` unless configured */
  credentials?: TCredentialsConfig;
  /** Validation limits for the conversation list's filter facets */
  conversationList?: TConversationListConfig;
  /** Bounds for the tool-call previews sent on conversation loads */
  toolCallPreviews?: TToolCallPreviewsConfig;
  /** Processed model specifications */
  modelSpecs?: TCustomConfig['modelSpecs'];
  /** Available tools */
  availableTools?: Record<string, FunctionTool>;
  endpoints?: {
    /** Admin exemption list of host:port pairs that bypass the SSRF private-IP block */
    allowedAddresses?: string[];
    /** How long the admin config catalog reuses a scope's model lists, in milliseconds */
    catalogModelsTtlMs?: number;
    /** OpenAI endpoint configuration */
    openAI?: Partial<TEndpoint>;
    /** Google endpoint configuration */
    google?: Partial<TGoogleEndpoint>;
    /** Bedrock endpoint configuration */
    bedrock?: Partial<TEndpoint> & { availableRegions?: string[] };
    /** Anthropic endpoint configuration with optional Vertex AI support */
    anthropic?: Partial<TAnthropicEndpoint> & {
      /** Validated Vertex AI configuration */
      vertexConfig?: TVertexAIConfig;
    };
    /** Azure OpenAI endpoint configuration */
    azureOpenAI?: TAzureConfig;
    /** Agents endpoint configuration */
    [EModelEndpoint.agents]?: Partial<TAgentsEndpoint>;
    /** Custom endpoints configuration */
    [EModelEndpoint.custom]?: TCustomEndpoints;
    /** Global endpoint configuration */
    all?: Partial<TEndpoint>;
  };
}

import { z } from 'zod';
import { openAISchema } from 'librechat-data-provider';
import type { BindToolsInput } from '@librechat/agents/langchain/language_models/chat_models';
import type { OpenAIClientOptions, Providers } from '@librechat/agents';
import type { TConfig } from 'librechat-data-provider';
import type { AzureOptions } from './azure';

export type OpenAIParameters = z.infer<typeof openAISchema>;

export type OpenAIModelOptions = Partial<OpenAIParameters>;

/**
 * `prompt_cache_retention`. Omit to use the provider's default.
 * `24h` requests up to 24 hours of retention on supported models
 * without an additional cache-write charge.
 */
export type OpenAIPromptCacheRetention = 'in-memory' | '24h';

/**
 * Partition a synthesized `prompt_cache_key` carries. `user` keeps each user's
 * cache accounting separate, as the `user` field already does; `shared` lets
 * one cached prefix serve every user running the same agent.
 */
export type OpenAIPromptCacheScope = 'user' | 'shared';

/**
 * Configuration options for the getLLMConfig function
 */
/**
 * What one discovered tool definition looked like before this conversation's `tool_search`
 * results reshaped it.
 */
export type PromptCacheConfiguredToolState = Record<
  string,
  { appended?: true; deferLoading?: boolean }
>;

export interface OpenAIConfigOptions {
  /** Server-authenticated principal. Omitted only for request-free policy discovery. */
  requestIdentity?: { userId?: string; tenantId?: string };
  /** Validated extra inference wire fields. */
  inferenceParameters?: Record<string, unknown>;
  modelOptions?: OpenAIModelOptions;
  transportTimeouts?: {
    bodyTimeout: number;
    headersTimeout: number;
  };
  directEndpoint?: boolean;
  reverseProxyUrl?: string | null;
  baseURLIsUserProvided?: boolean;
  /**
   * Whether the client gets only the organization, project, token and headers configured for it, as
   * on a custom endpoint, and not those its library reads from the environment
   * (`~/endpoints/environment`). An address from a user's own settings always works this way.
   */
  withholdVariables?: boolean;
  /**
   * The endpoint's name when a stored config document decides `reverseProxyUrl`: every connection
   * is checked, behind the proxy too, and what is refused is reported under this name.
   */
  storedEndpoint?: string;
  allowedAddresses?: string[] | null;
  defaultQuery?: Record<string, string | undefined>;
  headers?: Record<string, string>;
  proxy?: string | null;
  azure?: false | AzureOptions;
  streaming?: boolean;
  addParams?: Record<string, unknown>;
  dropParams?: string[];
  /** Endpoint-level prompt-cache levers, resolved from `librechat.yaml`. */
  promptCacheKeyEnabled?: boolean;
  promptCacheScope?: OpenAIPromptCacheScope;
  promptCacheRetention?: OpenAIPromptCacheRetention;
  /** The efforts an Azure deployment declares it accepts (its group's `reasoningEfforts`). */
  reasoningEfforts?: readonly string[];
  /** Suppress operational routing logs during policy discovery probes. */
  silent?: boolean;
  customParams?: Partial<TConfig['customParams']>;
}

export type OpenAIConfiguration = OpenAIClientOptions['configuration'];

export type OAIClientOptions = Omit<OpenAIClientOptions, 'verbosity'> & {
  include_reasoning?: boolean;
  /** Replays `reasoning_content` on tool-bearing turns (DeepSeek thinking-mode, #13366). */
  includeReasoningContent?: boolean;
  promptCache?: boolean;
  promptCacheTtl?: '5m' | '1h';
  /**
   * Endpoint policy allows a deterministic `prompt_cache_key` on this request.
   */
  promptCacheKeyEnabled?: boolean;
  /** Resolved before the run knows whether it can build a stable prefix. */
  promptCacheBreakpointAllowed?: boolean;
  /**
   * Partition the synthesized key carries. Read by `createRun` alongside the
   * flag above and, like it, removed before the request is sent.
   */
  promptCacheScope?: OpenAIPromptCacheScope;
  /**
   * Partition identity, stamped by `createRun` from the authenticated user of the run. Not
   * resolved with the policy above and never read back off the request.
   */
  promptCacheScopeId?: string;
  /** Tenant of the run, hashed into the key so a shared scope never spans tenants. Never sent. */
  promptCacheTenantId?: string;
  /**
   * Stable instruction sources the host folds into the dynamic system tail, an isolated
   * child's always-apply skill bodies.
   */
  promptCacheStableInstructions?: string;
  /**
   * What each tool definition this conversation discovered looked like before discovery
   * reshaped it.
   */
  promptCacheConfiguredToolState?: PromptCacheConfiguredToolState;
  /**
   * Declares that this client talks to a first-party OpenAI or Azure surface, which is
   * what gates the agents SDK's model-specific request constraints (GPT-6
   * Astra: Responses-only tool calls, rejected sampling parameters,
   * unsupported reasoning efforts). The SDK defaults them off and takes this as
   * a declaration rather than inferring it from a base URL, because only this
   * layer knows whether a URL is a faithful first-party route or a gateway.
   */
  firstPartyEndpoint?: boolean;
  _lc_stream_delay?: number;
  verbosity?: string | null;
};

/**
 * Return type for getLLMConfig function
 */
export interface LLMConfigResult<T = OAIClientOptions> {
  llmConfig: T;
  provider?: Providers;
  tools?: BindToolsInput[];
}

export type OpenAIConfigResult = LLMConfigResult<OAIClientOptions> & {
  configOptions?: OpenAIConfiguration;
};

import { z } from 'zod';
import { openAISchema } from 'librechat-data-provider';
import type { BindToolsInput } from '@librechat/agents/langchain/language_models/chat_models';
import type { OpenAIClientOptions, Providers } from '@librechat/agents';
import type { TConfig } from 'librechat-data-provider';
import type { AzureOptions } from './azure';

export type OpenAIParameters = z.infer<typeof openAISchema>;

export type OpenAIModelOptions = Partial<OpenAIParameters>;

/**
 * `prompt_cache_retention`. `'in-memory'` is the provider default lifetime;
 * `'24h'` opts into extended retention, which is billed differently.
 */
export type OpenAIPromptCacheRetention = 'in-memory' | '24h';

/**
 * Configuration options for the getLLMConfig function
 */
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
  allowedAddresses?: string[] | null;
  defaultQuery?: Record<string, string | undefined>;
  headers?: Record<string, string>;
  proxy?: string | null;
  azure?: false | AzureOptions;
  streaming?: boolean;
  addParams?: Record<string, unknown>;
  dropParams?: string[];
  /** Endpoint-level prompt cache retention, resolved from `librechat.yaml`. */
  promptCacheRetention?: OpenAIPromptCacheRetention;
  /** The efforts an Azure deployment declares it accepts (its group's `reasoningEfforts`). */
  reasoningEfforts?: readonly string[];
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

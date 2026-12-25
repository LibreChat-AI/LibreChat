import { z } from 'zod';
import { Dispatcher } from 'undici';
import { AuthKeys, anthropicSchema, TVertexAISchema } from 'librechat-data-provider';
import type { ThinkingDisplayWireValue } from 'librechat-data-provider';
import type { AnthropicClientOptions } from '@librechat/agents';
import type { GoogleServiceKey } from '../utils/key';
import type { LLMConfigResult } from './openai';

export type AnthropicParameters = z.infer<typeof anthropicSchema>;

export type AnthropicCredentials = {
  [AuthKeys.ANTHROPIC_API_KEY]?: string;
};

export type AnthropicVertexCredentials = {
  [AuthKeys.GOOGLE_SERVICE_KEY]: GoogleServiceKey;
};

/**
 * Vertex AI client options for configuring the Anthropic Vertex client.
 * These options are typically loaded from the YAML config or environment variables.
 */
export interface VertexAIClientOptions {
  /** Google Cloud region for Vertex AI (e.g., 'us-east5', 'europe-west1') */
  region?: string;
  /** Google Cloud Project ID */
  projectId?: string;
}

export interface ThinkingConfigEnabled {
  /**
   * Determines how many tokens Claude can use for its internal reasoning process.
   * Larger budgets can enable more thorough analysis for complex problems, improving
   * response quality.
   *
   * Must be ≥1024 and less than `max_tokens`.
   *
   * See
   * [extended thinking](https://docs.anthropic.com/en/docs/build-with-claude/extended-thinking)
   * for details.
   */
  budget_tokens: number;

  type: 'enabled';
}

export interface ThinkingConfigAdaptive {
  type: 'adaptive';
  display?: ThinkingDisplayWireValue;
}

export type AnthropicModelOptions = Partial<Omit<AnthropicParameters, 'thinking'>> & {
  thinking?: AnthropicParameters['thinking'] | null;
  user?: string;
};

/**
 * Configuration options for the getLLMConfig function
 */
export interface AnthropicConfigOptions {
  /** Validated extra inference wire fields. */
  inferenceParameters?: Record<string, unknown>;
  modelOptions?: AnthropicModelOptions;
  /** Proxy server URL */
  proxy?: string | null;
  /** URL for a reverse proxy, if used */
  reverseProxyUrl?: string | null;
  /** Whether the reverse proxy URL came from a user-stored credential */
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
  /** Admin-approved internal host:port exemptions for user-provided base URLs */
  allowedAddresses?: string[] | null;
  /** Default parameters to apply only if fields are undefined */
  defaultParams?: Record<string, unknown>;
  /** Additional parameters to add to the configuration */
  addParams?: Record<string, unknown>;
  /** Parameters to drop/exclude from the configuration */
  dropParams?: string[];
  /**
   * Admin-configured custom request headers (with unresolved placeholders).
   * Merged beneath provider-managed headers and resolved at request time.
   */
  headers?: Record<string, string>;
  /** Vertex AI specific options for Google Cloud configuration */
  vertexOptions?: VertexAIClientOptions;
  /** Full Vertex AI configuration including model mappings from YAML config */
  vertexConfig?: TVertexAISchema;
  /**
   * Send the resolved API key as `Authorization: Bearer <key>` instead of `x-api-key`
   * on native Anthropic custom endpoints. Default `false`.
   */
  bearerAuth?: boolean;
}

/**
 * Return type for getLLMConfig function
 */
export type AnthropicLLMConfigResult = LLMConfigResult<
  AnthropicClientOptions & {
    clientOptions?: {
      fetchOptions?: { dispatcher?: Dispatcher; redirect?: RequestRedirect };
    };
    stream?: boolean;
  }
>;

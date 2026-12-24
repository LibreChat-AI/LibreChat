import { Providers } from '@librechat/agents';
import { EModelEndpoint } from 'librechat-data-provider';

/** Where a request is served, for the providers whose limits depend on it. */
export interface ProviderRoute {
  /** The endpoint's name. Absent means the provider's own endpoint. */
  endpoint?: string;
  /** Anthropic served by Vertex AI. */
  vertex?: boolean;
}

const providerEndpoints = new Set<string>([
  EModelEndpoint.openAI,
  EModelEndpoint.azureOpenAI,
  EModelEndpoint.anthropic,
  EModelEndpoint.google,
  EModelEndpoint.bedrock,
  Providers.VERTEXAI,
]);

/**
 * Whether the endpoint reaches the provider's own API, whose documented limits are known. Any
 * other name is a custom endpoint: a gateway on the same wire format can take more, or less.
 */
export const isProviderEndpoint = (endpoint: string): boolean => providerEndpoints.has(endpoint);

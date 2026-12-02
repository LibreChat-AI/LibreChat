import { EModelEndpoint, normalizeEndpointName } from 'librechat-data-provider';
import type { TFileConfig } from 'librechat-data-provider';
import type { Providers } from '@librechat/agents';
import type { ServerRequest } from '~/types';
import { isConfiguredProviderMediaType } from '~/files/encode/utils';

/** Image types MCP tools return as `image` content; an endpoint opts in to each one. */
const MCP_IMAGE_INPUT_CANDIDATES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

/**
 * `fileConfig.endpoints` keys that must never opt a custom endpoint into MCP image artifacts:
 * fallback keys inherited by other endpoints, plus Assistants endpoints which submit only the
 * serialized tool output string and ignore image artifacts.
 */
const EXCLUDED_ENDPOINT_KEYS = new Set<string>([
  'default',
  EModelEndpoint.custom,
  EModelEndpoint.agents,
  EModelEndpoint.assistants,
  EModelEndpoint.azureAssistants,
]);

/**
 * Whether the endpoint's own `fileConfig.endpoints` entry lists `supportedMimeTypes`, looked up
 * by name as `getEndpointFileConfig` does. The merged endpoint config cannot tell: an entry
 * without its own list inherits an admin-configured `default`, `custom` or `agents` list.
 */
function declaresOwnMimeTypes(fileConfig: TFileConfig, endpoint: string): boolean {
  const endpoints = fileConfig.endpoints;
  const normalized = normalizeEndpointName(endpoint);
  if (
    !endpoints ||
    EXCLUDED_ENDPOINT_KEYS.has(endpoint) ||
    EXCLUDED_ENDPOINT_KEYS.has(normalized)
  ) {
    return false;
  }
  const ownKey = Object.prototype.hasOwnProperty.call(endpoints, endpoint)
    ? endpoint
    : Object.keys(endpoints).find(
        (key) => !EXCLUDED_ENDPOINT_KEYS.has(key) && normalizeEndpointName(key) === normalized,
      );
  const entry = ownKey ? endpoints[ownKey] : undefined;
  if (!entry || entry.disabled === true) {
    return false;
  }
  return Array.isArray(entry.supportedMimeTypes) && entry.supportedMimeTypes.length > 0;
}

/**
 * The image MIME types the request's endpoint explicitly accepts, for MCP tool image results.
 *
 * Providers on the parser's recognized list always receive tool images as image input. Any
 * other endpoint, such as an OpenAI-compatible custom endpoint, receives them only for the types
 * an admin listed in that endpoint's own `fileConfig.endpoints.<name>.supportedMimeTypes`. A
 * list it inherits (the built-in default, or an admin's `default`, `custom` or `agents` entry)
 * never counts, so a text-only model behind a custom endpoint keeps receiving no image input.
 * Assistants endpoints are always excluded because they submit only text tool outputs.
 */
type ImageInputConfigRequest = {
  config?: {
    fileConfig?: TFileConfig;
  };
};

export function resolveMCPImageInputMimeTypes(
  req: ImageInputConfigRequest | undefined,
  ...endpoints: Array<string | undefined>
): string[] {
  const fileConfig = req?.config?.fileConfig;
  const endpoint = endpoints.find((candidate): candidate is string => Boolean(candidate));
  if (!fileConfig || !endpoint || !declaresOwnMimeTypes(fileConfig, endpoint)) {
    return [];
  }
  return MCP_IMAGE_INPUT_CANDIDATES.filter((mimeType) =>
    isConfiguredProviderMediaType(
      req as ServerRequest,
      { provider: endpoint as Providers, endpoint },
      mimeType,
    ),
  );
}

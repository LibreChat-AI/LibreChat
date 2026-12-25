import { logger } from '@librechat/data-schemas';
import {
  EModelEndpoint,
  anthropicSettings,
  openAISettings,
  isRetiredEndpoint,
} from 'librechat-data-provider';
import type { TEndpointsConfig, TModelsConfig } from 'librechat-data-provider';
import { getSafeErrorMetadata } from '~/utils/errors';

type User = { requestUserId: string; userRole?: string };
type Selection = { endpoint: string; model: string };
type ConfigRequest = { user: { id: string; role?: string; tenantId?: string } };

export interface ResolvedImportEndpoint extends Selection {
  configuredModels?: readonly string[];
}

export interface ImportDefaultsDeps {
  getModelsConfig: (req: ConfigRequest) => Promise<TModelsConfig | null | undefined>;
  getEndpointsConfig: (req: ConfigRequest) => Promise<TEndpointsConfig | null>;
  getTenantId: () => string | undefined;
}

/**
 * Last-resort hardcoded defaults used only when the runtime models config is
 * unavailable or returns no models for the endpoint.
 */
export const FALLBACK_MODEL_BY_ENDPOINT: Partial<Record<string, string>> = {
  [EModelEndpoint.openAI]: openAISettings.model.default,
  [EModelEndpoint.anthropic]: anthropicSettings.model.default,
};

function listConfiguredModels(
  endpoint: string,
  modelsConfig?: TModelsConfig | null,
): string[] | undefined {
  const models = modelsConfig?.[endpoint];
  if (!Array.isArray(models)) {
    return undefined;
  }
  const configured = models.filter(
    (model): model is string => typeof model === 'string' && model.length > 0,
  );
  return configured.length > 0 ? configured : undefined;
}

/** The first non-empty model a runtime models config lists for an endpoint. */
export function pickFirstConfiguredModel(
  endpoint: string,
  modelsConfig?: TModelsConfig | null,
): string | undefined {
  return listConfiguredModels(endpoint, modelsConfig)?.[0];
}

/**
 * Preferred endpoint order for conversations cloned without a known source
 * endpoint. OpenAI is first so deployments that expose it keep prior behavior;
 * any other served endpoint is still selected when these are unavailable.
 */
const DEFAULT_ENDPOINT_PREFERENCE: readonly string[] = [
  EModelEndpoint.openAI,
  EModelEndpoint.anthropic,
  EModelEndpoint.google,
  EModelEndpoint.azureOpenAI,
  EModelEndpoint.bedrock,
];

export function createImportDefaults({
  getModelsConfig,
  getEndpointsConfig,
  getTenantId,
}: ImportDefaultsDeps): {
  resolveImportDefaultModel: (params: User & { endpoint: string }) => Promise<string>;
  resolveImportDefaultEndpoint: (params: User) => Promise<Selection>;
  resolveImportEndpoint: (
    params: User & { preferredEndpoint: string },
  ) => Promise<ResolvedImportEndpoint>;
} {
  const request = ({ requestUserId, userRole }: User): ConfigRequest => ({
    user: { id: requestUserId, role: userRole, tenantId: getTenantId() },
  });

  async function loadEndpoints(user: User): Promise<TEndpointsConfig | null> {
    try {
      return await getEndpointsConfig(request(user));
    } catch (error) {
      logger.warn('[import] Failed to read the served endpoints', getSafeErrorMetadata(error));
      return null;
    }
  }

  async function loadModels(user: User): Promise<TModelsConfig | null | undefined> {
    try {
      return await getModelsConfig(request(user));
    } catch (error) {
      logger.warn('[import] Failed to read the models config', getSafeErrorMetadata(error));
      return null;
    }
  }

  /**
   * Whether the deployment serves an endpoint to the user, as `GET /api/endpoints`
   * reports it. The models config also lists default models for providers that are
   * not set up, so it cannot tell. When the lookup fails or lists nothing, every
   * endpoint counts as served and the models config alone decides.
   */
  async function loadServed(user: User): Promise<(endpoint: string) => boolean> {
    const served = await loadEndpoints(user);
    if (served != null && Object.keys(served).length > 0) {
      return (endpoint) =>
        Object.prototype.hasOwnProperty.call(served, endpoint) && Boolean(served[endpoint]);
    }
    return () => true;
  }

  /**
   * Resolves the default model that imported conversations should be saved with
   * for a given endpoint. Prefers the first model exposed by the runtime models
   * config (admin-configured / provider-discovered), and only falls back to the
   * hardcoded per-endpoint default if the runtime config is empty or fails.
   */
  async function resolveImportDefaultModel({
    endpoint,
    ...user
  }: User & { endpoint: string }): Promise<string> {
    try {
      const configured = pickFirstConfiguredModel(endpoint, await getModelsConfig(request(user)));
      if (configured) {
        return configured;
      }
    } catch (error) {
      logger.warn('[import] Failed to resolve a default model from modelsConfig', {
        endpoint,
        ...getSafeErrorMetadata(error),
      });
    }
    return FALLBACK_MODEL_BY_ENDPOINT[endpoint] ?? openAISettings.model.default;
  }

  /**
   * Resolves an endpoint and default model for an external import whose source
   * prefers a given provider (for example `openAI` for ChatGPT or `anthropic` for
   * Claude). Keeps the preferred endpoint when the deployment serves it; otherwise
   * falls back to a served non-retired endpoint (preferring endpoints that expose
   * models and avoiding `agents` unless it is the sole served endpoint).
   */
  async function resolveImportEndpoint({
    preferredEndpoint,
    ...user
  }: User & { preferredEndpoint: string }): Promise<ResolvedImportEndpoint> {
    const [models, served] = await Promise.all([loadModels(user), loadEndpoints(user)]);
    const servedKeys = served != null ? Object.keys(served) : [];
    const hasServed = servedKeys.length > 0;
    const isServed = (endpoint: string): boolean =>
      !hasServed ||
      (Object.prototype.hasOwnProperty.call(served, endpoint) && Boolean(served?.[endpoint]));
    const fallbackFor = (endpoint: string): string =>
      FALLBACK_MODEL_BY_ENDPOINT[endpoint] ?? openAISettings.model.default;

    if (!isRetiredEndpoint(preferredEndpoint) && isServed(preferredEndpoint)) {
      const configured = listConfiguredModels(preferredEndpoint, models);
      return {
        endpoint: preferredEndpoint,
        model: configured?.[0] ?? fallbackFor(preferredEndpoint),
        ...(configured && { configuredModels: configured }),
      };
    }

    const candidates = [
      ...new Set([
        ...DEFAULT_ENDPOINT_PREFERENCE,
        ...servedKeys,
        ...(models ? Object.keys(models) : []),
      ]),
    ];

    for (const endpoint of candidates) {
      if (
        endpoint === EModelEndpoint.agents ||
        isRetiredEndpoint(endpoint) ||
        !isServed(endpoint)
      ) {
        continue;
      }
      const configured = listConfiguredModels(endpoint, models);
      if (configured) {
        return { endpoint, model: configured[0], configuredModels: configured };
      }
    }

    for (const endpoint of candidates) {
      if (
        endpoint === EModelEndpoint.agents ||
        isRetiredEndpoint(endpoint) ||
        !isServed(endpoint)
      ) {
        continue;
      }
      return { endpoint, model: fallbackFor(endpoint) };
    }

    if (hasServed && isServed(EModelEndpoint.agents)) {
      return { endpoint: EModelEndpoint.agents, model: fallbackFor(preferredEndpoint) };
    }

    return { endpoint: preferredEndpoint, model: fallbackFor(preferredEndpoint) };
  }

  /**
   * Resolves an endpoint and model the requesting user can actually use, for
   * conversations cloned without a known source endpoint (shared forks, whose
   * original endpoint is stripped from the sanitized payload). Picks the first
   * preferred endpoint that the deployment serves to the user and that lists
   * models, then any other such endpoint (excluding retired endpoints), so a deployment that doesn't serve OpenAI doesn't
   * produce a conversation on an endpoint it does not offer. Falls back to OpenAI
   * defaults only when the runtime models config is unavailable or lists no model
   * for a served endpoint.
   */
  async function resolveImportDefaultEndpoint(user: User): Promise<Selection> {
    try {
      const [models, isServed] = await Promise.all([
        getModelsConfig(request(user)),
        loadServed(user),
      ]);
      if (models) {
        const ordered = [
          ...DEFAULT_ENDPOINT_PREFERENCE,
          ...Object.keys(models).filter(
            (endpoint) => !DEFAULT_ENDPOINT_PREFERENCE.includes(endpoint),
          ),
        ];
        for (const endpoint of ordered) {
          if (isRetiredEndpoint(endpoint) || !isServed(endpoint)) {
            continue;
          }
          const model = pickFirstConfiguredModel(endpoint, models);
          if (model) {
            return { endpoint, model };
          }
        }
      }
    } catch (error) {
      logger.warn(
        '[import] Failed to resolve a default endpoint from modelsConfig',
        getSafeErrorMetadata(error),
      );
    }
    return { endpoint: EModelEndpoint.openAI, model: openAISettings.model.default };
  }

  return { resolveImportDefaultModel, resolveImportDefaultEndpoint, resolveImportEndpoint };
}

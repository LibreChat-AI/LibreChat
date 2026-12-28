import { logger } from '@librechat/data-schemas';
import {
  EModelEndpoint,
  anthropicSettings,
  getEndpointField,
  openAISettings,
  isRetiredEndpoint,
  isEphemeralAgentId,
} from 'librechat-data-provider';
import type { TEndpointsConfig, TModelsConfig } from 'librechat-data-provider';
import { getSafeErrorMetadata } from '~/utils/errors';

type User = { requestUserId: string; userRole?: string };
type Selection = { endpoint: string; model: string };
type ConfigRequest = { user: { id: string; role?: string; tenantId?: string } };

export interface ResolvedImportEndpoint extends Selection {
  configuredModels?: readonly string[];
  endpointType?: string;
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

const BUILT_IN_IMPORT_ENDPOINTS = new Set<string>(
  Object.values(EModelEndpoint).filter(
    (endpoint) =>
      endpoint !== EModelEndpoint.agents &&
      endpoint !== EModelEndpoint.custom &&
      !isRetiredEndpoint(endpoint),
  ),
);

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
    const servedLoaded = served != null;
    const servedKeys = servedLoaded ? Object.keys(served) : [];
    const hasServed = servedKeys.length > 0;
    const isServed = (endpoint: string): boolean =>
      !servedLoaded ||
      (Object.prototype.hasOwnProperty.call(served, endpoint) && Boolean(served?.[endpoint]));
    const fallbackFor = (endpoint: string): string =>
      FALLBACK_MODEL_BY_ENDPOINT[endpoint] ?? openAISettings.model.default;
    const typeFor = (endpoint: string): string | undefined =>
      getEndpointField(served, endpoint, 'type');

    const preferredConfigured = listConfiguredModels(preferredEndpoint, models);
    const hasConfiguredModelFallback =
      !servedLoaded &&
      Object.keys(models ?? {}).some(
        (endpoint) =>
          endpoint !== EModelEndpoint.agents &&
          !isRetiredEndpoint(endpoint) &&
          listConfiguredModels(endpoint, models) != null,
      );
    const preferredUsable =
      !isRetiredEndpoint(preferredEndpoint) &&
      (servedLoaded
        ? isServed(preferredEndpoint)
        : preferredConfigured != null ||
          (!hasConfiguredModelFallback && BUILT_IN_IMPORT_ENDPOINTS.has(preferredEndpoint)));

    if (preferredUsable) {
      const endpointType = typeFor(preferredEndpoint);
      return {
        endpoint: preferredEndpoint,
        model: preferredConfigured?.[0] ?? fallbackFor(preferredEndpoint),
        ...(preferredConfigured && { configuredModels: preferredConfigured }),
        ...(endpointType && { endpointType }),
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
        const endpointType = typeFor(endpoint);
        return {
          endpoint,
          model: configured[0],
          configuredModels: configured,
          ...(endpointType && { endpointType }),
        };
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
      const endpointType = typeFor(endpoint);
      return {
        endpoint,
        model: fallbackFor(endpoint),
        ...(endpointType && { endpointType }),
      };
    }

    if (hasServed && isServed(EModelEndpoint.agents)) {
      const endpointType = typeFor(EModelEndpoint.agents);
      return {
        endpoint: EModelEndpoint.agents,
        model: fallbackFor(preferredEndpoint),
        ...(endpointType && { endpointType }),
      };
    }

    if (
      servedLoaded ||
      isRetiredEndpoint(preferredEndpoint) ||
      !BUILT_IN_IMPORT_ENDPOINTS.has(preferredEndpoint)
    ) {
      return { endpoint: EModelEndpoint.openAI, model: openAISettings.model.default };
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

export interface ResolveLibreChatImportTargetParams {
  jsonData: Record<string, unknown>;
  requestUserId: string;
  userRole?: string;
  tenantId?: string;
  resolveImportEndpoint: (
    params: User & { preferredEndpoint: string },
  ) => Promise<ResolvedImportEndpoint>;
  getAllowedAgents?: (
    viewer: { userId: string; role?: string; tenantId?: string },
    ids: string[],
  ) => Promise<ReadonlySet<string>>;
}

export interface ResolvedLibreChatImportTarget {
  endpoint: string;
  defaultModel: string;
  options: Record<string, unknown>;
  endpointChanged: boolean;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/**
 * Resolves the target endpoint, model, and conversation options for a LibreChat JSON import.
 * Keeps a configured endpoint and model when valid, validates agent existence and user access
 * for `agents` exports, and falls back through `resolveImportEndpoint` with a valid model
 * whenever the exported endpoint, agent, or model is unavailable or retired.
 */
export async function resolveLibreChatImportTarget({
  jsonData,
  requestUserId,
  userRole,
  tenantId,
  resolveImportEndpoint,
  getAllowedAgents,
}: ResolveLibreChatImportTargetParams): Promise<ResolvedLibreChatImportTarget> {
  const rawOptions = isPlainRecord(jsonData.options) ? jsonData.options : {};
  const rawEndpoint =
    nonEmpty(jsonData.endpoint) ?? nonEmpty(rawOptions.endpoint) ?? EModelEndpoint.openAI;
  const rawModel = nonEmpty(rawOptions.model) ?? nonEmpty(jsonData.model);
  const rawAgentId = nonEmpty(rawOptions.agent_id) ?? nonEmpty(jsonData.agent_id);

  let resolved: ResolvedImportEndpoint;
  let endpointChanged: boolean;
  let keepAgentId = false;

  if (rawEndpoint === EModelEndpoint.agents) {
    let usableAgent = false;
    if (rawAgentId && !isEphemeralAgentId(rawAgentId) && getAllowedAgents) {
      const allowed = await getAllowedAgents({ userId: requestUserId, role: userRole, tenantId }, [
        rawAgentId,
      ]);
      usableAgent = allowed.has(rawAgentId);
    }

    if (usableAgent) {
      resolved = await resolveImportEndpoint({
        preferredEndpoint: EModelEndpoint.agents,
        requestUserId,
        userRole,
      });
      if (resolved.endpoint === EModelEndpoint.agents) {
        endpointChanged = false;
        keepAgentId = true;
      } else {
        endpointChanged = true;
      }
    } else {
      const providerFallback = nonEmpty(rawOptions.provider);
      const preferredEndpoint =
        providerFallback &&
        providerFallback !== EModelEndpoint.agents &&
        !isRetiredEndpoint(providerFallback)
          ? providerFallback
          : EModelEndpoint.openAI;
      resolved = await resolveImportEndpoint({
        preferredEndpoint,
        requestUserId,
        userRole,
      });
      endpointChanged = true;
    }
  } else {
    resolved = await resolveImportEndpoint({
      preferredEndpoint: rawEndpoint,
      requestUserId,
      userRole,
    });
    endpointChanged = resolved.endpoint !== rawEndpoint;
  }

  let chosenModel = resolved.model;
  if (rawModel) {
    if (resolved.configuredModels?.length) {
      chosenModel = resolved.configuredModels.includes(rawModel) ? rawModel : resolved.model;
    } else if (!endpointChanged) {
      chosenModel = rawModel;
    }
  }

  const options: Record<string, unknown> = {
    ...rawOptions,
    endpoint: resolved.endpoint,
    model: chosenModel,
  };
  if (endpointChanged || isRetiredEndpoint(rawEndpoint)) {
    delete options.endpointType;
    delete options.spec;
    delete options.agent_id;
    delete options.assistant_id;
    delete options.provider;
  }
  if (resolved.endpointType) {
    options.endpointType = resolved.endpointType;
  }
  if (!keepAgentId) {
    delete options.agent_id;
  } else if (rawAgentId) {
    options.agent_id = rawAgentId;
  }

  return {
    endpoint: resolved.endpoint,
    defaultModel: resolved.model,
    options,
    endpointChanged,
  };
}

/** Updates message-level endpoints when a LibreChat import fell back to a different endpoint. */
export function applyLibreChatImportEndpoint<T extends Record<string, unknown>>(
  messages: T[],
  target: Pick<ResolvedLibreChatImportTarget, 'endpoint' | 'endpointChanged'>,
): T[] {
  if (!target.endpointChanged) {
    return messages;
  }
  return messages.map((message) => ({ ...message, endpoint: target.endpoint }));
}

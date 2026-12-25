import { logger } from '@librechat/data-schemas';
import { EModelEndpoint } from 'librechat-data-provider';
import type { TEndpointsConfig, TModelsConfig, TConfig } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { ServedCustomEndpoint } from '~/endpoints/custom/config';
import type { TurnCaller } from '~/agents/scope';
import { resolveServedCustomEndpoints } from '~/endpoints/custom/config';
import { getBlockedEndpoints } from '~/endpoints/address';
import { getSafeErrorMetadata } from '~/utils/errors';
import { isUserProvided } from '~/utils/common';

/**
 * The served definition of each custom endpoint whose list is decided by `models.filter`, by
 * served name: the last served definition of a name, as the endpoint and model routes use.
 * `filter` requires `fetch`, since without a fetched catalog there is nothing to intersect.
 */
function servedFilteredEndpoints(appConfig?: AppConfig | null): Map<string, ServedCustomEndpoint> {
  const managed = new Map<string, ServedCustomEndpoint>();
  const custom = appConfig?.endpoints?.[EModelEndpoint.custom];
  if (!Array.isArray(custom)) {
    return managed;
  }
  for (const [name, endpoint] of resolveServedCustomEndpoints(custom)) {
    if (endpoint.models?.filter && endpoint.models.fetch) {
      managed.set(name, endpoint);
    }
  }
  return managed;
}

/** Served names of the custom endpoints whose list is decided by `models.filter`. */
export function filterManagedEndpoints(appConfig?: AppConfig | null): Set<string> {
  return new Set(servedFilteredEndpoints(appConfig).keys());
}

/**
 * Whether a request names a filter-managed custom endpoint that has no models to serve. Such an
 * endpoint is unavailable, so a request for one of its models is not an illegal model request.
 */
export function isEndpointWithheld(
  appConfig: AppConfig | null | undefined,
  catalogKey: string,
  models: readonly string[],
): boolean {
  return models.length === 0 && filterManagedEndpoints(appConfig).has(catalogKey);
}

/**
 * Removes filter-managed custom endpoints with no models available to the
 * request — an empty model list renders as an empty picker entry and an
 * unusable Agent Builder provider. User-provided endpoints are kept: their
 * empty list reflects the user's own key, and the picker entry is the route to
 * fixing it. Fails open when the models config is absent or has no entry for
 * an endpoint.
 */
export function withholdEmptyEndpoints(
  endpointsConfig: TEndpointsConfig,
  modelsConfig: TModelsConfig | null | undefined,
  filterManaged: ReadonlySet<string>,
): TEndpointsConfig {
  if (endpointsConfig == null || modelsConfig == null || filterManaged.size === 0) {
    return endpointsConfig;
  }

  const available: Record<string, TConfig | null | undefined> = {};
  for (const [name, config] of Object.entries(endpointsConfig)) {
    const models = modelsConfig[name];
    const withhold =
      filterManaged.has(name) &&
      config?.type === EModelEndpoint.custom &&
      !config.userProvide &&
      !config.userProvideURL &&
      Array.isArray(models) &&
      models.length === 0;

    if (withhold) {
      logger.debug(`[withholdEmptyEndpoints] "${name}": no models available for this request`);
      continue;
    }
    available[name] = config;
  }

  return available;
}

/** Marks the endpoints whose stored address the server refuses, so the client can say so. */
function markBlockedEndpoints(
  endpointsConfig: TEndpointsConfig,
  blocked: ReadonlySet<string>,
): TEndpointsConfig {
  if (endpointsConfig == null || blocked.size === 0) {
    return endpointsConfig;
  }
  return Object.fromEntries(
    Object.entries(endpointsConfig).map(([name, config]) => [
      name,
      config?.type === EModelEndpoint.custom && blocked.has(name)
        ? { ...config, addressBlocked: true }
        : config,
    ]),
  );
}

export interface AvailableEndpointsDeps {
  getEndpointsConfig: (req: TurnCaller) => Promise<TEndpointsConfig>;
  /** Custom endpoint models for a config; one call coalesces endpoints sharing a gateway. */
  loadConfigModels: (
    scope: Pick<TurnCaller, 'user'> & { config: AppConfig },
  ) => Promise<TModelsConfig>;
}

/**
 * The endpoints a request may be offered. Withholding happens here and nowhere else: other
 * callers of `getEndpointsConfig` read configuration keys (`defaultParamsEndpoint`,
 * `userProvide`) that withholding would remove. Without `models.filter` this stays the cached
 * config read, with no models resolution. An endpoint whose stored address is refused is offered
 * marked as such.
 */
export async function getAvailableEndpointsConfig(
  req: TurnCaller,
  deps: AvailableEndpointsDeps,
): Promise<TEndpointsConfig> {
  const [endpointsConfig, blocked] = await Promise.all([
    getOfferedEndpointsConfig(req, deps),
    getBlockedEndpoints(req.config),
  ]);
  return markBlockedEndpoints(endpointsConfig, blocked);
}

async function getOfferedEndpointsConfig(
  req: TurnCaller,
  deps: AvailableEndpointsDeps,
): Promise<TEndpointsConfig> {
  /** Only server-key endpoints are withheld, so only their catalogs are worth fetching here. */
  const checked = [...servedFilteredEndpoints(req.config).values()].filter(
    (endpoint) => !isUserProvided(endpoint.apiKey) && !isUserProvided(endpoint.baseURL),
  );
  if (req.config == null || checked.length === 0) {
    return deps.getEndpointsConfig(req);
  }
  const config: AppConfig = {
    ...req.config,
    endpoints: { ...req.config.endpoints, [EModelEndpoint.custom]: checked },
  };
  const [endpointsConfig, modelsConfig] = await Promise.all([
    deps.getEndpointsConfig(req),
    /** Fail open: an unresolvable models config withholds nothing. */
    deps.loadConfigModels({ user: req.user, config }).catch((error: unknown) => {
      logger.error(
        '[getAvailableEndpointsConfig] Could not resolve available models',
        getSafeErrorMetadata(error),
      );
      return null;
    }),
  ]);
  return withholdEmptyEndpoints(endpointsConfig, modelsConfig, filterManagedEndpoints(config));
}

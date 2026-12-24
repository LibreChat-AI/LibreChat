import crypto from 'crypto';
import { logger } from '@librechat/data-schemas';
import {
  ErrorTypes,
  EModelEndpoint,
  extractEnvVariable,
  normalizeEndpointName,
} from 'librechat-data-provider';
import type { TModelsConfig, TEndpoint } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { CatalogDiscoveryOptions, FetchModelsParams } from '~/endpoints/models';
import type { GetUserKeyValuesFunction, UserKeyValues } from '~/types';
import type { ServedCustomEndpoint } from '~/endpoints/custom/config';
import type { GetAppConfigOptions } from '~/app/service';
import type { TurnCaller } from '~/agents/scope';
import { fetchModels as defaultFetchModels, resolveModelFetchTimeout } from '~/endpoints/models';
import { isServedCustomEndpoint, resolveServedCustomEndpoints } from '~/endpoints/custom/config';
import { getTokenConfigKey } from '~/endpoints/custom/initialize';
import { getAppConfigOptionsFromUser } from '~/app/service';
import { isStoredEndpoint } from '~/endpoints/address';

/**
 * Built-in endpoints whose configured `models` list replaces their `*_MODELS`
 * environment list. Read per request, so principal overrides can narrow them.
 */
type ConfiguredModelListEndpoint =
  | EModelEndpoint.openAI
  | EModelEndpoint.google
  | EModelEndpoint.anthropic
  | EModelEndpoint.bedrock;

const CONFIGURED_MODEL_LIST_ENDPOINTS: readonly ConfiguredModelListEndpoint[] = [
  EModelEndpoint.openAI,
  EModelEndpoint.google,
  EModelEndpoint.anthropic,
  EModelEndpoint.bedrock,
];

/**
 * The model list configured for a built-in endpoint in the resolved config, or
 * `undefined` when none is set. A configured list replaces the environment list
 * and makes provider discovery unnecessary.
 */
export function configuredModelList(
  appConfig: AppConfig | null | undefined,
  endpoint: ConfiguredModelListEndpoint,
): string[] | undefined {
  const models = appConfig?.endpoints?.[endpoint]?.models;
  if (!Array.isArray(models)) {
    return undefined;
  }
  const names: string[] = [];
  for (const model of models) {
    const name = typeof model === 'string' ? model : model?.name;
    if (typeof name === 'string') {
      names.push(name);
    }
  }
  return names;
}
import { resolveConfigSecret } from '~/admin/secrets';
import { validateEndpointURL } from '~/auth';
import { tokenConfigCache } from '~/cache';
import { getSafeErrorMetadata, isUserProvided } from '~/utils';

/**
 * Stable fingerprint of a headers object, used to disambiguate the
 * in-request fetch-coalescing key. Two endpoints that share the same
 * baseURL+apiKey but configure different headers must NOT share a fetch
 * promise, otherwise the first endpoint's filtered /models response would
 * be reused for the other in the same request.
 */
function headersFingerprint(headers: Record<string, string> | undefined): string {
  if (!headers || Object.keys(headers).length === 0) {
    return '';
  }
  const ordered = Object.keys(headers)
    .sort()
    .map((k) => [k, headers[k]]);
  return crypto.createHash('sha256').update(JSON.stringify(ordered)).digest('hex').slice(0, 16);
}

interface ResolvedEndpoint {
  name: string;
  endpoint: ServedCustomEndpoint;
  apiKey: string;
  baseURL: string;
  apiKeyIsUserProvided: boolean;
  baseURLIsUserProvided: boolean;
  baseURLIsStored: boolean;
}

export interface LoadConfigModelsDeps {
  getAppConfig: (params: GetAppConfigOptions) => Promise<AppConfig>;
  getUserKeyValues: GetUserKeyValuesFunction;
  fetchModels?: (params: FetchModelsParams) => Promise<string[]>;
}

export function createLoadConfigModels(deps: LoadConfigModelsDeps) {
  const { getAppConfig, getUserKeyValues, fetchModels = defaultFetchModels } = deps;

  return async function loadConfigModels(
    req: TurnCaller,
    requestedEndpoint?: string,
    options?: CatalogDiscoveryOptions,
  ): Promise<TModelsConfig> {
    if (options?.strictDiscovery && requestedEndpoint == null) {
      throw new Error('Strict model discovery requires an endpoint');
    }
    const appConfig = req.config ?? (await getAppConfig(getAppConfigOptionsFromUser(req.user)));
    if (!appConfig) {
      return {};
    }

    const modelsConfig: TModelsConfig = {};
    const azureConfig = appConfig.endpoints?.[EModelEndpoint.azureOpenAI];
    const { modelNames } = azureConfig ?? {};

    if (
      modelNames &&
      azureConfig &&
      (requestedEndpoint == null || requestedEndpoint === EModelEndpoint.azureOpenAI)
    ) {
      modelsConfig[EModelEndpoint.azureOpenAI] = modelNames;
    }

    for (const endpoint of CONFIGURED_MODEL_LIST_ENDPOINTS) {
      if (requestedEndpoint != null && requestedEndpoint !== endpoint) {
        continue;
      }
      const models = configuredModelList(appConfig, endpoint);
      if (models) {
        modelsConfig[endpoint] = models;
      }
    }

    if (!Array.isArray(appConfig.endpoints?.[EModelEndpoint.custom])) {
      return modelsConfig;
    }

    const definitions = appConfig.endpoints[EModelEndpoint.custom] as TEndpoint[];
    const selected =
      requestedEndpoint == null
        ? undefined
        : resolveServedCustomEndpoints(definitions).get(requestedEndpoint);
    let customEndpoints: ServedCustomEndpoint[];
    if (requestedEndpoint == null) customEndpoints = definitions.filter(isServedCustomEndpoint);
    else customEndpoints = selected ? [selected] : [];

    const fetchPromisesMap: Record<string, Promise<string[]>> = {};
    const uniqueKeyToEndpointsMap: Record<string, string[]> = {};
    /** tokenKey the deduped fetch cached its token config under, so siblings
     *  sharing the fetch can be backfilled with the same config afterward */
    const uniqueKeyToTokenKey: Record<string, string> = {};
    const endpointsMap: Record<string, ServedCustomEndpoint> = {};
    const tenantId = req.user?.tenantId;

    const resolved: ResolvedEndpoint[] = [];
    const userKeyEndpoints: ResolvedEndpoint[] = [];

    for (let i = 0; i < customEndpoints.length; i++) {
      const endpoint = customEndpoints[i];
      const { name: configName, baseURL, apiKey } = endpoint;
      const name = normalizeEndpointName(configName);
      endpointsMap[name] = endpoint;
      modelsConfig[name] = [];

      const resolvedApiKey = resolveConfigSecret(apiKey) ?? '';
      const resolvedBaseURL = extractEnvVariable(baseURL);
      const entry: ResolvedEndpoint = {
        name,
        endpoint,
        apiKey: resolvedApiKey,
        baseURL: resolvedBaseURL,
        apiKeyIsUserProvided: isUserProvided(resolvedApiKey),
        baseURLIsUserProvided: isUserProvided(resolvedBaseURL),
        baseURLIsStored: isStoredEndpoint(appConfig, endpoint),
      };
      resolved.push(entry);

      if (
        endpoint.models?.fetch &&
        (entry.apiKeyIsUserProvided || entry.baseURLIsUserProvided) &&
        req.user?.id
      ) {
        userKeyEndpoints.push(entry);
      }
    }

    const userKeyMap = new Map<string, UserKeyValues | null>();
    if (userKeyEndpoints.length > 0 && req.user?.id) {
      const userId = req.user.id;
      const results = await Promise.allSettled(
        userKeyEndpoints.map((e) => getUserKeyValues({ userId, name: e.name })),
      );
      for (let i = 0; i < userKeyEndpoints.length; i++) {
        const settled = results[i];
        if (settled.status === 'fulfilled') {
          userKeyMap.set(userKeyEndpoints[i].name, settled.value);
        } else {
          const msg =
            settled.reason instanceof Error ? settled.reason.message : String(settled.reason);
          const isKeyNotFound =
            msg.includes(ErrorTypes.NO_USER_KEY) || msg.includes(ErrorTypes.INVALID_USER_KEY);
          if (isKeyNotFound) {
            logger.debug(
              `[loadConfigModels] No user key stored for endpoint "${userKeyEndpoints[i].name}"`,
            );
          } else {
            logger.warn(
              `[loadConfigModels] Failed to retrieve user key for "${userKeyEndpoints[i].name}":`,
              getSafeErrorMetadata(settled.reason),
            );
          }
          userKeyMap.set(userKeyEndpoints[i].name, null);
        }
      }
    }

    for (const {
      name,
      endpoint,
      apiKey: API_KEY,
      baseURL: BASE_URL,
      apiKeyIsUserProvided,
      baseURLIsUserProvided,
      baseURLIsStored,
    } of resolved) {
      const { models, headers: endpointHeaders } = endpoint;
      const fetchTimeout = resolveModelFetchTimeout(models?.fetchTimeoutMs);
      // Include the provider, header fingerprint, effective fetch timeout and reported-context
      // opt-in so two admin-trusted endpoints that share the same baseURL+apiKey do not reuse
      // each other's filtered list or token config, or starve a longer timeout budget within
      // the same request.
      const uniqueKey = crypto
        .createHash('sha256')
        .update(
          JSON.stringify([
            BASE_URL,
            API_KEY,
            endpoint.provider ?? '',
            endpoint.bearerAuth === true,
            headersFingerprint(endpointHeaders),
            fetchTimeout,
            baseURLIsStored,
            models?.fetchTokenConfig === true,
          ]),
        )
        .digest('hex');

      if (models?.fetch && !apiKeyIsUserProvided && !baseURLIsUserProvided) {
        if (!fetchPromisesMap[uniqueKey]) {
          /** User-scoped when configured headers resolve per user - the
           *  derived token config must not be cached under the shared name */
          const tokenKey = getTokenConfigKey(endpoint, name, req.user?.id ?? '', tenantId);
          uniqueKeyToTokenKey[uniqueKey] = tokenKey;
          fetchPromisesMap[uniqueKey] = fetchModels({
            name,
            provider: endpoint.provider,
            bearerAuth: endpoint.bearerAuth === true,
            apiKey: API_KEY,
            baseURL: BASE_URL,
            baseURLIsUserProvided: false,
            baseURLIsStored,
            allowedAddresses: appConfig.endpoints?.allowedAddresses,
            user: req.user?.id,
            userObject: req.user,
            headers: endpointHeaders,
            direct: endpoint.directEndpoint,
            userIdQuery: models.userIdQuery,
            tokenKey,
            timeout: models.fetchTimeoutMs,
            reportedContext: models.fetchTokenConfig === true,
            ...options,
          });
        }
        uniqueKeyToEndpointsMap[uniqueKey] = uniqueKeyToEndpointsMap[uniqueKey] || [];
        uniqueKeyToEndpointsMap[uniqueKey].push(name);
        continue;
      }

      if (models?.fetch && userKeyMap.has(name)) {
        const userKeyValues = userKeyMap.get(name);
        const resolvedApiKey =
          apiKeyIsUserProvided || baseURLIsUserProvided ? userKeyValues?.apiKey : API_KEY;
        const resolvedBaseURL = baseURLIsUserProvided ? userKeyValues?.baseURL : BASE_URL;

        if (resolvedApiKey && resolvedBaseURL) {
          const userFetchKey = `user:${req.user?.id}:${name}`;
          fetchPromisesMap[userFetchKey] =
            fetchPromisesMap[userFetchKey] ||
            (async () => {
              if (baseURLIsUserProvided) {
                await validateEndpointURL(
                  resolvedBaseURL,
                  name,
                  appConfig.endpoints?.allowedAddresses,
                );
              }
              return fetchModels({
                name,
                provider: endpoint.provider,
                bearerAuth: endpoint.bearerAuth === true,
                apiKey: resolvedApiKey,
                baseURL: resolvedBaseURL,
                baseURLIsUserProvided,
                baseURLIsStored: baseURLIsStored && !baseURLIsUserProvided,
                allowedAddresses: appConfig.endpoints?.allowedAddresses,
                user: req.user?.id,
                userObject: req.user,
                // Do not forward header overrides when the base URL is
                // user-supplied: configured templates such as
                // {{LIBRECHAT_OPENID_ID_TOKEN}} would otherwise resolve and be
                // sent to a destination the user controls, leaking the user's
                // identity token. Header overrides are only safe for endpoints
                // whose base URL is admin-trusted.
                headers: baseURLIsUserProvided ? undefined : endpointHeaders,
                direct: endpoint.directEndpoint,
                userIdQuery: models.userIdQuery,
                skipCache: true,
                /** Fetched with the user's key/URL - always user-scoped */
                tokenKey: getTokenConfigKey(endpoint, name, req.user?.id ?? '', tenantId),
                timeout: models.fetchTimeoutMs,
                reportedContext: models.fetchTokenConfig === true,
                ...options,
              });
            })();
          uniqueKeyToEndpointsMap[userFetchKey] = uniqueKeyToEndpointsMap[userFetchKey] || [];
          uniqueKeyToEndpointsMap[userFetchKey].push(name);
          continue;
        }
      }

      if (options?.strictDiscovery && models?.fetch) {
        throw new Error('Model discovery credentials unavailable');
      }
      if (Array.isArray(models?.default)) {
        modelsConfig[name] = models.default.map((model) =>
          typeof model === 'string' ? model : model.name,
        );
      }
    }

    const settledResults = await Promise.allSettled(Object.values(fetchPromisesMap));
    const uniqueKeys = Object.keys(fetchPromisesMap);

    for (let i = 0; i < settledResults.length; i++) {
      const currentKey = uniqueKeys[i];
      const settled = settledResults[i];
      const associatedNames = uniqueKeyToEndpointsMap[currentKey];
      if (settled.status === 'rejected') {
        if (options?.strictDiscovery) {
          throw settled.reason;
        }
        logger.warn(
          `[loadConfigModels] Model fetch failed for "${associatedNames.join('", "')}":`,
          getSafeErrorMetadata(settled.reason),
        );
      }
      const modelData = settled.status === 'fulfilled' ? settled.value : [];
      if (options?.strictDiscovery && !Array.isArray(modelData)) {
        throw new Error('Model discovery returned no catalog');
      }
      /** Built once per fetch result, shared by every endpoint over that gateway. */
      let fetchedSet: Set<string> | null = null;

      for (const name of associatedNames) {
        const endpoint = endpointsMap[name];
        const defaults = (endpoint.models?.default ?? []).map((m) =>
          typeof m === 'string' ? m : m.name,
        );

        if (!options?.strictDiscovery && !modelData?.length) {
          modelsConfig[name] = defaults;
          continue;
        }

        /** Serve declared ∩ fetched, in declared order — the list is authored
         *  for display. Declaring a model the gateway lacks is inert, but a
         *  typo and a retired model look identical from the picker, hence the
         *  debug log. */
        if (endpoint.models?.filter) {
          fetchedSet ??= new Set(modelData);
          const fetched = fetchedSet;
          const served: string[] = [];
          const absent: string[] = [];
          for (const model of defaults) {
            (fetched.has(model) ? served : absent).push(model);
          }
          if (absent.length > 0) {
            logger.debug(
              `[loadConfigModels] "${name}": declared but not offered by the gateway: ${absent.join(', ')}`,
            );
          }
          modelsConfig[name] = served;
          continue;
        }

        modelsConfig[name] = modelData;
      }

      /** A shared fetch caches token config under one endpoint's tokenKey;
       *  copy it to the siblings so /token-config resolves each by its own
       *  name (the query is staleTime:Infinity and won't recover otherwise) */
      const winnerTokenKey = uniqueKeyToTokenKey[currentKey];
      if (settled.status === 'fulfilled' && winnerTokenKey != null && associatedNames.length > 1) {
        try {
          const cache = tokenConfigCache();
          const config = await cache.get(winnerTokenKey);
          if (config != null) {
            for (const name of associatedNames) {
              const siblingKey = getTokenConfigKey(
                endpointsMap[name],
                name,
                req.user?.id ?? '',
                tenantId,
              );
              if (siblingKey !== winnerTokenKey) {
                await cache.set(siblingKey, config);
              }
            }
          }
        } catch (error) {
          logger.warn(
            `[loadConfigModels] Failed to share token config for "${associatedNames.join('", "')}":`,
            getSafeErrorMetadata(error),
          );
        }
      }
    }

    return modelsConfig;
  };
}

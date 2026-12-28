import { Providers } from '@librechat/agents';
import {
  ErrorTypes,
  envVarRegex,
  EModelEndpoint,
  FetchTokenConfig,
  extractEnvVariable,
} from 'librechat-data-provider';
import type { TEndpoint } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type {
  InitializeResultBase,
  EndpointTokenConfig,
  AnthropicModelOptions,
  ProviderInitializeParams,
} from '~/types';
import { assertStoredAddress, getEndpointURLs, isStoredEndpoint } from '~/endpoints/address';
import { getLLMConfig as getAnthropicLLMConfig } from '~/endpoints/anthropic/llm';
import { resolveModelTransportTimeouts } from '~/agents/config';
import { extractDefaultParams } from '~/endpoints/openai/llm';
import { isUserProvided, checkUserKeyExpiry } from '~/utils';
import { withSupportedEffort } from '~/endpoints/reasoning';
import { getOpenAIConfig } from '~/endpoints/openai/config';
import { getScopedTokenConfigKey } from '~/endpoints/keys';
import { resolveCustomEndpointParameters } from './config';
import { getCustomEndpointConfig } from '~/app/config';
import { resolveEndpointRuntime } from '~/types';
import { fetchModels } from '~/endpoints/models';
import { validateEndpointURL } from '~/auth';
import { tokenConfigCache } from '~/cache';

const { PROXY } = process.env;

function getTenantTokenScope(tenantId?: string | null): string {
  const normalizedTenantId = typeof tenantId === 'string' ? tenantId.trim() : '';
  return normalizedTenantId;
}

/** How long a failed token config fetch is remembered. */
const TOKEN_CONFIG_FAILURE_TTL_MS = 30_000;

/**
 * Cache key for an endpoint's fetched token config. User-scoped when the
 * model fetch can resolve per-user: user-provided key/URL, or header
 * templates forwarded against an admin-trusted base URL — making the
 * response, and therefore the derived token config, user-specific. Otherwise
 * tenant-scoped when a tenant id is available because custom endpoint config
 * is resolved per tenant.
 */
export function getTokenConfigKey(
  endpointConfig: Partial<TEndpoint>,
  endpoint: string,
  userId: string,
  tenantId?: string | null,
): string {
  const hasTokenConfig = endpointConfig.tokenConfig != null;
  if (hasTokenConfig) {
    return endpoint;
  }

  const userProvidesKey = isUserProvided(extractEnvVariable(endpointConfig.apiKey ?? ''));
  const userProvidesURL = isUserProvided(extractEnvVariable(endpointConfig.baseURL ?? ''));
  const willForwardUserScopedHeaders = !!endpointConfig?.headers && !userProvidesURL;
  const tenantScope = getTenantTokenScope(tenantId);

  if (userProvidesKey || userProvidesURL || willForwardUserScopedHeaders) {
    return tenantScope
      ? getScopedTokenConfigKey('tenant-user', [tenantScope, endpoint, userId])
      : `${endpoint}:${userId}`;
  }

  return tenantScope ? getScopedTokenConfigKey('tenant', [tenantScope, endpoint]) : endpoint;
}

/**
 * Whether requests to a custom endpoint use the token config fetched with its
 * model list: always for OpenRouter and Helicone, and for any endpoint that
 * sets `models.fetchTokenConfig`.
 */
export function usesFetchedTokenConfig(endpoint: string, config: Partial<TEndpoint>): boolean {
  return (
    FetchTokenConfig[endpoint.toLowerCase() as keyof typeof FetchTokenConfig] != null ||
    config.models?.fetchTokenConfig === true
  );
}

const FREE_TOKEN_RATES = {
  prompt: 0,
  completion: 0,
  write: 0,
  read: 0,
  write1h: 0,
  write12h: 0,
  cacheWrite: 0,
  cacheRead: 0,
  cacheWrite1h: 0,
} as const;

/**
 * Builds an {@link EndpointTokenConfig} with zero billing and advertised rates
 * for every model while preserving per-model `context` limits from a static
 * `tokenConfig` or fetched cache without mutating `base`. The wildcard entry
 * omits `context` so unlisted models continue to resolve built-in limits.
 */
export function toFreeTokenConfig(base?: EndpointTokenConfig): EndpointTokenConfig {
  const result: EndpointTokenConfig = {};
  if (base != null) {
    for (const [model, config] of Object.entries(base)) {
      if (model === '*') {
        continue;
      }
      if (config?.context != null) {
        result[model] = { ...FREE_TOKEN_RATES, context: config.context };
      }
    }
  }
  result['*'] = { ...FREE_TOKEN_RATES };
  return result;
}

/**
 * Maps an admin-facing static `tokenConfig` to the billing shape: the UI uses
 * `cacheWrite`/`cacheWrite1h`/`cacheRead`, but `getCacheMultiplier` indexes
 * `write`/`write1h`/`read`.
 * Adds those keys (preserving the originals) so cache tokens bill at the
 * configured rate instead of the prompt-rate fallback.
 */
export function toBillingTokenConfig(
  tokenConfig: Record<string, Record<string, number>>,
): EndpointTokenConfig {
  const result: EndpointTokenConfig = {};
  for (const [model, rates] of Object.entries(tokenConfig)) {
    const mapped = { ...rates } as Record<string, number>;
    if (rates.cacheWrite != null) {
      mapped.write = rates.cacheWrite;
    }
    if (rates.cacheWrite1h != null) {
      mapped.write1h = rates.cacheWrite1h;
    }
    if (rates.cacheRead != null) {
      mapped.read = rates.cacheRead;
    }
    result[model] = mapped as EndpointTokenConfig[string];
  }
  return result;
}

/**
 * Builds custom options from endpoint configuration
 */
function buildCustomOptions(
  endpointConfig: Partial<TEndpoint>,
  appConfig?: AppConfig,
  endpointTokenConfig?: Record<string, unknown>,
  forwardHeaders = true,
) {
  const customOptions: Record<string, unknown> = {
    addParams: endpointConfig.addParams,
    dropParams: endpointConfig.dropParams,
    customParams: endpointConfig.customParams,
    titleConvo: endpointConfig.titleConvo,
    titleModel: endpointConfig.titleModel,
    modelDisplayLabel: endpointConfig.modelDisplayLabel,
    titleMethod: endpointConfig.titleMethod ?? 'completion',
    directEndpoint: endpointConfig.directEndpoint,
    titleMessageRole: endpointConfig.titleMessageRole,
    streamRate: endpointConfig.streamRate,
    endpointTokenConfig,
    /** Honored only for api.x.ai: `getOpenAILLMConfig` ignores them on every other host. */
    promptCacheKeyEnabled: endpointConfig.promptCacheKey,
    promptCacheScope: endpointConfig.promptCacheScope,
  };

  if (forwardHeaders) {
    customOptions.headers = endpointConfig.headers;
  }

  const allConfig = appConfig?.endpoints?.all;
  if (allConfig?.streamRate != null) {
    customOptions.streamRate = allConfig.streamRate;
  }
  customOptions.promptCacheKeyEnabled ??= allConfig?.promptCacheKey;
  customOptions.promptCacheScope ??= allConfig?.promptCacheScope;

  return customOptions;
}

/**
 * Builds a native Anthropic (`/v1/messages`) config for a custom endpoint that
 * declares `provider: anthropic`, pointing the Anthropic client at the custom
 * `baseURL`/`apiKey`. Returns `provider: anthropic` so the agent uses the native
 * Anthropic client instead of the OpenAI-compatible one. Headers stay unresolved
 * here and resolve at request time via `resolveConfigHeaders`.
 */
function buildAnthropicCustomConfig({
  apiKey,
  baseURL,
  modelOptions,
  inferenceParameters,
  endpointConfig,
  userProvidesURL,
  storedEndpoint,
  allowedAddresses,
}: {
  apiKey: string;
  baseURL: string;
  modelOptions: AnthropicModelOptions;
  inferenceParameters?: Record<string, unknown>;
  endpointConfig: Partial<TEndpoint>;
  userProvidesURL: boolean;
  storedEndpoint?: string;
  allowedAddresses?: string[] | null;
}): InitializeResultBase {
  const result = getAnthropicLLMConfig(apiKey, {
    modelOptions,
    inferenceParameters,
    proxy: PROXY ?? undefined,
    reverseProxyUrl: baseURL,
    baseURLIsUserProvided: userProvidesURL,
    withholdVariables: true,
    storedEndpoint,
    allowedAddresses,
    headers: userProvidesURL ? undefined : endpointConfig.headers,
    addParams: endpointConfig.addParams,
    dropParams: endpointConfig.dropParams,
    bearerAuth: endpointConfig.bearerAuth === true,
    /** Apply admin `customParams.paramDefinitions` defaults (e.g. promptCache,
     *  web_search, thinking) the OpenAI-compatible path gets via `getOpenAIConfig`. */
    defaultParams: extractDefaultParams(endpointConfig.customParams?.paramDefinitions),
  });
  return {
    llmConfig: result.llmConfig as InitializeResultBase['llmConfig'],
    tools: result.tools,
    provider: Providers.ANTHROPIC,
  };
}

/**
 * Initializes a custom endpoint client configuration.
 * This function handles custom endpoints defined in librechat.yaml, including
 * user-provided API keys and URLs.
 *
 * @param params - Configuration parameters
 * @returns Promise resolving to endpoint configuration options
 * @throws Error if config is missing, API key is not provided, or base URL is missing
 */
export async function initializeCustom(
  params: ProviderInitializeParams,
): Promise<InitializeResultBase> {
  const { endpoint, model_parameters, inferenceParameters, db } = params;
  const { appConfig, user, requestBody } = resolveEndpointRuntime(params);
  const { key: expiresAt } = requestBody;

  const configuredEndpoint = getCustomEndpointConfig({
    endpoint,
    appConfig,
  });

  if (!configuredEndpoint) {
    throw new Error(`Config not found for the ${endpoint} custom endpoint.`);
  }

  const CUSTOM_API_KEY = extractEnvVariable(configuredEndpoint.apiKey ?? '');
  const CUSTOM_BASE_URL = extractEnvVariable(configuredEndpoint.baseURL ?? '');

  if (CUSTOM_API_KEY.match(envVarRegex)) {
    throw new Error(`Missing API Key for ${endpoint}.`);
  }

  if (CUSTOM_BASE_URL.match(envVarRegex)) {
    throw new Error(`Missing Base URL for ${endpoint}.`);
  }

  const endpointConfig = {
    ...configuredEndpoint,
    customParams: resolveCustomEndpointParameters(configuredEndpoint, CUSTOM_BASE_URL),
  };
  const userProvidesKey = isUserProvided(CUSTOM_API_KEY);
  const userProvidesURL = isUserProvided(CUSTOM_BASE_URL);

  // Expiry is only checked when present: the Agents API sends an OpenAI-compatible
  // request body that does not include `key` (the expiry timestamp), so expiresAt
  // will be undefined in that flow. The key is still fetched regardless.
  if (expiresAt && (userProvidesKey || userProvidesURL)) {
    checkUserKeyExpiry(expiresAt, endpoint);
  }

  let userValues = null;
  if (userProvidesKey || userProvidesURL) {
    userValues = await db.getUserKeyValues({ userId: user?.id ?? '', name: endpoint });
  }

  const apiKey = userProvidesKey || userProvidesURL ? userValues?.apiKey : CUSTOM_API_KEY;
  const baseURL = userProvidesURL ? userValues?.baseURL : CUSTOM_BASE_URL;

  if ((userProvidesKey || userProvidesURL) && !apiKey) {
    throw new Error(
      JSON.stringify({
        type: ErrorTypes.NO_USER_KEY,
      }),
    );
  }

  if (userProvidesURL && !baseURL) {
    throw new Error(
      JSON.stringify({
        type: ErrorTypes.NO_BASE_URL,
      }),
    );
  }

  if (!apiKey) {
    throw new Error(`${endpoint} API key not provided.`);
  }

  if (!baseURL) {
    throw new Error(`${endpoint} Base URL not provided.`);
  }

  const allowedAddresses = appConfig?.endpoints?.allowedAddresses;
  if (userProvidesURL) {
    await validateEndpointURL(baseURL, endpoint, allowedAddresses);
  }
  const isStored = isStoredEndpoint(appConfig, configuredEndpoint);
  if (isStored) {
    await assertStoredAddress(endpoint, getEndpointURLs(configuredEndpoint), allowedAddresses);
  }
  const storedEndpoint = isStored && !userProvidesURL ? endpoint : undefined;

  let endpointTokenConfig: EndpointTokenConfig | undefined;

  const userId = user?.id ?? '';
  const tenantId = user?.tenantId;

  /** The stored effort is checked against the provider's catalog, an independent read: it starts
   *  here and is awaited where the model options are built, so it overlaps token discovery below
   *  instead of following it. The no-op catch keeps an early failure from going unhandled. */
  const requestedOptions = { ...(model_parameters ?? {}), user: userId };
  const effortCheck =
    params.reasoningCapabilityDeps == null
      ? undefined
      : withSupportedEffort(
          requestedOptions,
          endpointConfig as TEndpoint,
          params.reasoningCapabilityDeps,
        );
  effortCheck?.catch(() => undefined);

  const cache = tokenConfigCache();
  const hasTokenConfig = endpointConfig.tokenConfig != null;
  const fetchesTokenConfig = usesFetchedTokenConfig(endpoint, endpointConfig);
  const tokenKey = getTokenConfigKey(endpointConfig, endpoint, userId, tenantId);

  if (hasTokenConfig) {
    /** A static override is authoritative — use it for the agent's billing
     *  and balance checks, not just the advertised UI token config. Mirror
     *  the admin-facing `cacheWrite`/`cacheRead` keys onto the `write`/`read`
     *  keys the billing multiplier reads. */
    endpointTokenConfig = toBillingTokenConfig(
      endpointConfig.tokenConfig as Record<string, Record<string, number>>,
    );
  } else {
    const cachedConfig = fetchesTokenConfig && (await cache.get(tokenKey));
    endpointTokenConfig = (cachedConfig as EndpointTokenConfig) || undefined;
  }

  /** A recent failed fetch is not retried on every turn; a success fills `tokenKey` itself. */
  const failureKey = `${tokenKey}:failed`;
  if (
    fetchesTokenConfig &&
    endpointConfig.models?.fetch &&
    !endpointTokenConfig &&
    !(await cache.get(failureKey))
  ) {
    await fetchModels({
      signal: params.signal,
      apiKey,
      provider: endpointConfig.provider,
      bearerAuth: endpointConfig.bearerAuth === true,
      baseURL,
      baseURLIsUserProvided: userProvidesURL,
      baseURLIsStored: storedEndpoint != null,
      allowedAddresses,
      name: endpoint,
      user: userId,
      tokenKey,
      userObject: user,
      // Mirror the security guard in `loadConfigModels`: never forward
      // header overrides when the base URL is user-supplied - configured
      // templates like {{LIBRECHAT_OPENID_ID_TOKEN}} would otherwise resolve
      // and leak the user's identity token to a destination the user controls.
      headers: userProvidesURL ? undefined : endpointConfig.headers,
      timeout: endpointConfig.models.fetchTimeoutMs,
      reportedContext: endpointConfig.models.fetchTokenConfig === true,
      // Note: when both `headers` and `userObject` are supplied below, the
      // MODEL_QUERIES cache inside `fetchModels` is automatically skipped,
      // which prevents a per-user filtered model list from leaking across
      // users. The token-config cache key (`tokenKey`) is also user-scoped
      // above when these headers will be forwarded.
    });
    endpointTokenConfig = (await cache.get(tokenKey)) as EndpointTokenConfig | undefined;
    if (!endpointTokenConfig) {
      await cache.set(failureKey, true, TOKEN_CONFIG_FAILURE_TTL_MS);
    }
  }

  if (endpointConfig.freeOfCharge === true) {
    endpointTokenConfig = toFreeTokenConfig(endpointTokenConfig);
  }

  const customOptions = buildCustomOptions(
    endpointConfig,
    appConfig,
    endpointTokenConfig,
    !userProvidesURL,
  );

  const clientOptions: Record<string, unknown> = {
    reverseProxyUrl: baseURL ?? null,
    baseURLIsUserProvided: userProvidesURL,
    withholdVariables: true,
    storedEndpoint,
    allowedAddresses,
    transportTimeouts: resolveModelTransportTimeouts(appConfig?.endpoints?.agents),
    proxy: PROXY ?? null,
    ...customOptions,
  };

  const modelOptions = effortCheck == null ? requestedOptions : await effortCheck;

  let options: InitializeResultBase;
  if (endpointConfig.provider === EModelEndpoint.anthropic) {
    /** Native Anthropic `/v1/messages` client against the custom baseURL/apiKey.
     *  `useLegacyContent` is intentionally left unset (matches the built-in
     *  Anthropic endpoint, which uses native content formatting). */
    options = buildAnthropicCustomConfig({
      apiKey,
      baseURL,
      modelOptions: modelOptions as AnthropicModelOptions,
      inferenceParameters,
      endpointConfig,
      userProvidesURL,
      storedEndpoint,
      allowedAddresses,
    });
    options.endpointTokenConfig = endpointTokenConfig;
  } else {
    const finalClientOptions = {
      ...clientOptions,
      requestIdentity: { userId, tenantId },
      modelOptions,
      inferenceParameters,
    };
    options = getOpenAIConfig(apiKey, finalClientOptions, endpoint);
    if (options != null) {
      options.useLegacyContent = true;
      options.endpointTokenConfig = endpointTokenConfig;
    }
  }

  const streamRate = clientOptions.streamRate as number | undefined;
  if (streamRate != null) {
    options.llmConfig._lc_stream_delay = streamRate;
  }

  return options;
}

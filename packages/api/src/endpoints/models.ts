import axios from 'axios';
import crypto from 'crypto';
import { logger } from '@librechat/data-schemas';
import {
  Time,
  CacheKeys,
  KnownEndpoints,
  EModelEndpoint,
  defaultModels,
  initialModelsConfig,
  MAX_MODEL_FETCH_TIMEOUT_MS,
  DEFAULT_MODEL_FETCH_TIMEOUT_MS,
} from 'librechat-data-provider';
import type { AxiosRequestConfig, AxiosResponse } from 'axios';
import type { TEndpoint } from 'librechat-data-provider';
import type { RequestUser } from '~/types';
import {
  processModelData,
  extractBaseURL,
  isUserProvided,
  resolveHeaders,
  deriveBaseURL,
  logAxiosError,
  getSafeErrorMetadata,
  inputSchema,
  applyAxiosProxyConfig,
  detachOnAbort,
} from '~/utils';
import { assertStoredAddress, guardStoredRequest, isOpenAIHost } from '~/endpoints/address';
import { getModelCacheTokenConfigKey, isScopedTokenConfigKey } from '~/endpoints/keys';
import { filterUnshadowedHeaders, mergeHeaders } from '~/utils/headers';
import { createSSRFSafeAgents, validateEndpointURL } from '~/auth';
import { standardCache, tokenConfigCache } from '~/cache';

type SSRFSafeAgents = ReturnType<typeof createSSRFSafeAgents>;

/** Provider requests in flight by cache key, so concurrent cache misses for one key share one. */
const ollamaRequests = new Map<string, Promise<string[]>>();
const modelsRequests = new Map<string, Promise<AxiosResponse>>();

/**
 * Runs `start` unless a request is already in flight under `key`, which is then joined. A request
 * leaves the map as soon as it settles, so neither a result nor a failure outlives it. An empty
 * key is never shared.
 */
function shareInFlight<T>(
  requests: Map<string, Promise<T>>,
  key: string,
  start: () => Promise<T>,
): Promise<T> {
  if (!key) {
    return start();
  }
  const active = requests.get(key);
  if (active != null) {
    return active;
  }
  const request: Promise<T> = start().finally(() => {
    if (requests.get(key) === request) {
      requests.delete(key);
    }
  });
  requests.set(key, request);
  return request;
}

export interface CatalogDiscoveryOptions {
  /** Fail when provider discovery cannot establish the model list. */
  strictDiscovery?: boolean;
}

export interface FetchModelsParams extends CatalogDiscoveryOptions {
  /** User ID for API requests */
  user?: string;
  /** API key for authentication */
  apiKey: string;
  /** Base URL for the API */
  baseURL?: string;
  /** Whether the base URL came from a user-stored credential */
  baseURLIsUserProvided?: boolean;
  /** Whether a stored config document decides the base URL, which is then checked */
  baseURLIsStored?: boolean;
  /** Internal host:port exemptions for user-provided and stored base URLs */
  allowedAddresses?: string[] | null;
  /** Endpoint name (defaults to 'openAI') */
  name?: string;
  /** Native provider configured on a custom endpoint. */
  provider?: TEndpoint['provider'];
  /** Send the API key as `Authorization: Bearer` instead of `x-api-key` on native Anthropic custom endpoints. */
  bearerAuth?: boolean;
  /** Whether directEndpoint was configured */
  direct?: boolean;
  /** Whether to fetch from Azure */
  azure?: boolean;
  /** Whether to send user ID as query parameter */
  userIdQuery?: boolean;
  /** Whether to create token configuration from API response */
  createTokenConfig?: boolean;
  /** Cache key for token configuration (uses name if omitted) */
  tokenKey?: string;
  /** Optional headers for the request */
  headers?: Record<string, string> | null;
  /** Optional user object for header resolution */
  userObject?: Partial<RequestUser>;
  /** Skip MODEL_QUERIES cache (e.g., for user-provided keys) */
  skipCache?: boolean;
  /** Optional request timeout in milliseconds (defaults to 5000, max 300000) */
  timeout?: number;
  /** Stops this caller waiting; a request shared with other callers keeps running. */
  signal?: AbortSignal;
}

/**
 * Resolves a model discovery request timeout in milliseconds.
 * Falls back to `DEFAULT_MODEL_FETCH_TIMEOUT_MS` for missing or non-positive values
 * so axios never receives `timeout: 0` (which disables timeouts), and caps at
 * `MAX_MODEL_FETCH_TIMEOUT_MS`.
 */
export function resolveModelFetchTimeout(timeout?: number): number {
  if (typeof timeout !== 'number' || !Number.isFinite(timeout)) {
    return DEFAULT_MODEL_FETCH_TIMEOUT_MS;
  }
  const ms = Math.trunc(timeout);
  if (ms < 1) {
    return DEFAULT_MODEL_FETCH_TIMEOUT_MS;
  }
  return Math.min(ms, MAX_MODEL_FETCH_TIMEOUT_MS);
}

function applyUserProvidedBaseURLProtection(
  options: AxiosRequestConfig,
  ssrfAgents?: SSRFSafeAgents,
): AxiosRequestConfig {
  if (!ssrfAgents) {
    return options;
  }

  options.maxRedirects = 0;

  options.proxy = false;
  options.httpAgent = ssrfAgents.httpAgent;
  options.httpsAgent = ssrfAgents.httpsAgent;

  return options;
}

/**
 * Fetches Ollama models from the specified base API path.
 * @param baseURL - The Ollama server URL
 * @param options - Optional configuration
 * @returns Promise resolving to array of model names
 */
async function fetchOllamaModels(
  baseURL: string,
  options: {
    headers?: Record<string, string> | null;
    ssrfAgents?: SSRFSafeAgents;
    /** Guards the request to a stored address ({@link guardStoredRequest}). */
    guard?: (options: AxiosRequestConfig, url: string) => void;
    user?: Partial<RequestUser>;
    timeout?: number;
  } = {},
): Promise<string[]> {
  if (!baseURL) {
    return [];
  }

  const url = `${deriveBaseURL(baseURL)}/api/tags`;

  const resolvedHeaders = resolveHeaders({
    headers: options.headers ?? undefined,
    user: options.user,
    stripUnresolved: true,
  });

  const requestOptions: AxiosRequestConfig & {
    headers: Record<string, string>;
    timeout: number;
  } = {
    headers: resolvedHeaders,
    timeout: resolveModelFetchTimeout(options.timeout),
  };
  applyUserProvidedBaseURLProtection(requestOptions, options.ssrfAgents);
  options.guard?.(requestOptions, url);

  const response = await axios.get<{ models: Array<{ name: string }> }>(url, requestOptions);

  return response.data.models.map((tag) => tag.name);
}

async function cacheModelList(
  cache: ReturnType<typeof standardCache> | null,
  cacheKey: string,
  models: string[],
): Promise<void> {
  if (!cache || !cacheKey || models.length === 0) {
    return;
  }
  try {
    await cache.set(cacheKey, models, Time.TWO_MINUTES);
  } catch (error) {
    logger.warn('[fetchModels] Failed to cache models:', getSafeErrorMetadata(error));
  }
}

async function backfillTokenConfigFromModelCache(
  cacheKey: string,
  tokenKey: string,
): Promise<boolean> {
  const cachedTokenConfig = await tokenConfigCache().get(getModelCacheTokenConfigKey(cacheKey));
  if (cachedTokenConfig == null) {
    return false;
  }

  await tokenConfigCache().set(tokenKey, cachedTokenConfig);
  return true;
}

/**
 * Splits a string by commas and trims each resulting value.
 * @param input - The input string to split.
 * @returns An array of trimmed values.
 */
export function splitAndTrim(input: string | null | undefined): string[] {
  if (!input || typeof input !== 'string') {
    return [];
  }
  return input
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function isModelList(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((model) => typeof model === 'string' && model.length > 0)
  );
}

function isModelEntry(item: unknown): item is { id: string } {
  return (
    item != null &&
    typeof item === 'object' &&
    !Array.isArray(item) &&
    typeof (item as { id?: unknown }).id === 'string' &&
    (item as { id: string }).id.length > 0
  );
}

/** Extracts model IDs from either `{ data: [...] }` or a plain JSON array of `{ id }` objects. */
function extractModelIds(input: unknown): string[] {
  if (Array.isArray(input)) {
    if (!input.every(isModelEntry)) {
      throw new Error('Invalid model discovery response');
    }
    return input.map((item) => item.id);
  }
  if (
    input != null &&
    typeof input === 'object' &&
    Array.isArray((input as { data?: unknown }).data)
  ) {
    return (input as { data: Array<{ id: string }> }).data.map((item) => item.id);
  }
  throw new Error('Invalid model discovery response');
}

/**
 * Fetches models from the specified base API path or Azure, based on the provided configuration.
 *
 * @param params - The parameters for fetching the models.
 * @returns A promise that resolves to an array of model identifiers.
 */
export async function fetchModels({
  user,
  apiKey,
  baseURL: _baseURL,
  baseURLIsUserProvided = false,
  baseURLIsStored = false,
  allowedAddresses,
  name = EModelEndpoint.openAI,
  provider,
  bearerAuth = false,
  direct = false,
  azure = false,
  userIdQuery = false,
  createTokenConfig = true,
  tokenKey,
  headers,
  userObject,
  skipCache = false,
  strictDiscovery = false,
  timeout,
  signal,
}: FetchModelsParams): Promise<string[]> {
  let models: string[] = [];
  const isCustomAnthropic = provider === EModelEndpoint.anthropic;
  // The native client appends /v1/messages to the configured base URL.
  // Built-in Anthropic discovery already supplies a base URL ending in /v1.
  let baseURL = _baseURL;
  if (isCustomAnthropic && baseURL) {
    baseURL = `${baseURL.replace(/\/+$/, '')}/v1`;
  } else if (direct) {
    baseURL = extractBaseURL(baseURL ?? '') ?? undefined;
  }

  if ((!baseURL && !azure) || !apiKey) {
    if (strictDiscovery) {
      throw new Error('Model discovery credentials or base URL unavailable');
    }
    return models;
  }

  const ssrfAgents = baseURLIsUserProvided ? createSSRFSafeAgents(allowedAddresses) : undefined;
  if (baseURLIsUserProvided && baseURL) {
    await validateEndpointURL(baseURL, name, allowedAddresses);
  } else if (baseURLIsStored && baseURL) {
    await assertStoredAddress(name, [baseURL], allowedAddresses);
  }
  const guard =
    baseURLIsStored && !baseURLIsUserProvided
      ? (options: AxiosRequestConfig, url: string) =>
          void guardStoredRequest(options, url, allowedAddresses)
      : undefined;

  // The MODEL_QUERIES cache is keyed by baseURL, apiKey, and native provider. That's safe
  // when the response is identical for every caller, but fails when callers
  // forward header templates that resolve to a user-bound value (e.g.
  // `Authorization: Bearer {{LIBRECHAT_OPENID_ID_TOKEN}}`): one user's
  // filtered list could otherwise be served to the next request that
  // shares the same baseURL+apiKey. Skip the cache whenever both `headers`
  // and `userObject` are supplied, since that's the signal the caller is
  // resolving headers against a specific user's identity.
  const hasUserScopedHeaders = !!headers && Object.keys(headers).length > 0 && !!userObject;
  const shouldCache = !skipCache && !(userIdQuery && user) && !hasUserScopedHeaders;
  const cacheKey = shouldCache
    ? modelsCacheKey(baseURL ?? '', apiKey, provider, bearerAuth, guard != null)
    : '';
  const requestTimeout = resolveModelFetchTimeout(timeout);
  /** Include effective timeout so concurrent callers with different budgets do not starve each other. */
  const inFlightKey = cacheKey ? `${cacheKey}:${requestTimeout}` : '';
  const modelsCache = shouldCache ? standardCache(CacheKeys.MODEL_QUERIES) : null;
  if (modelsCache && cacheKey) {
    try {
      const cachedModels = await modelsCache.get(cacheKey);
      if (
        cachedModels &&
        (!strictDiscovery || (isModelList(cachedModels) && cachedModels.length > 0))
      ) {
        if (createTokenConfig && tokenKey) {
          const tokenConfigBackfilled = await backfillTokenConfigFromModelCache(cacheKey, tokenKey);
          if (!tokenConfigBackfilled && isScopedTokenConfigKey(tokenKey)) {
            models = cachedModels as string[];
          } else {
            return cachedModels as string[];
          }
        } else {
          return cachedModels as string[];
        }
      }
    } catch (error) {
      logger.warn('[fetchModels] Failed to read cached models:', getSafeErrorMetadata(error));
    }
  }

  if (!isCustomAnthropic && name && name.toLowerCase().startsWith(KnownEndpoints.ollama)) {
    let ollamaModels: string[] | null = null;
    try {
      ollamaModels = await shareInFlight(ollamaRequests, inFlightKey, () =>
        fetchOllamaModels(baseURL ?? '', {
          headers,
          ssrfAgents,
          guard,
          user: userObject,
          timeout: requestTimeout,
        }),
      );
    } catch (ollamaError) {
      logAxiosError({
        message:
          'Failed to fetch models from Ollama API. Attempting to fetch via OpenAI-compatible endpoint.',
        error: ollamaError as Error,
      });
    }
    if (ollamaModels !== null && (!strictDiscovery || isModelList(ollamaModels))) {
      await cacheModelList(modelsCache, cacheKey, ollamaModels);
      return ollamaModels;
    }
  }

  try {
    // Resolve template variables (e.g. {{LIBRECHAT_OPENID_ID_TOKEN}}) in the
    // configured headers, mirroring fetchOllamaModels above. Without this,
    // placeholder strings are forwarded literally on the model-fetch path.
    const resolvedHeaders = resolveHeaders({
      headers: headers ?? undefined,
      user: userObject,
      stripUnresolved: true,
    });

    const options: AxiosRequestConfig & {
      headers: Record<string, string>;
      timeout: number;
    } = {
      headers: {
        ...resolvedHeaders,
      },
      timeout: requestTimeout,
    };

    if (isCustomAnthropic || name === EModelEndpoint.anthropic) {
      // Keep configured custom headers (e.g. gateway metadata) while the
      // provider-managed auth/version headers stay authoritative.
      const useBearerAuth = isCustomAnthropic && bearerAuth === true;
      const baseHeaders = useBearerAuth
        ? filterUnshadowedHeaders({ Authorization: '', 'x-api-key': '' }, resolvedHeaders)
        : resolvedHeaders;
      const providerHeaders: Record<string, string> = useBearerAuth
        ? {
            Authorization: `Bearer ${apiKey}`,
            'anthropic-version': process.env.ANTHROPIC_VERSION || '2023-06-01',
          }
        : {
            'x-api-key': apiKey,
            'anthropic-version': process.env.ANTHROPIC_VERSION || '2023-06-01',
          };
      options.headers = mergeHeaders(baseHeaders, providerHeaders) ?? providerHeaders;
    } else {
      // Only fall back to the apiKey-based Bearer when the configured
      // headers did not already supply an Authorization. This lets
      // auth-aware proxies (e.g. LiteLLM with JWT auth) receive the user's
      // token on /v1/models so they can return a per-user filtered list.
      const hasAuthHeader = Object.keys(options.headers).some(
        (k) => k.toLowerCase() === 'authorization',
      );
      if (!hasAuthHeader) {
        options.headers.Authorization = `Bearer ${apiKey}`;
      }
    }

    /** A gateway of the OpenAI endpoint gets the organization too, another endpoint's does not. */
    const isForeign = baseURLIsStored || name !== EModelEndpoint.openAI;
    const url = new URL(`${(baseURL ?? '').replace(/\/+$/, '')}${azure ? '' : '/models'}`);
    if (
      !baseURLIsUserProvided &&
      process.env.OPENAI_ORGANIZATION &&
      (isForeign ? isOpenAIHost(baseURL) : url.hostname.toLowerCase().includes('openai'))
    ) {
      options.headers['OpenAI-Organization'] = process.env.OPENAI_ORGANIZATION;
    }

    if (user && userIdQuery) {
      url.searchParams.append('user', user);
    }
    applyAxiosProxyConfig(options, url);
    applyUserProvidedBaseURLProtection(options, ssrfAgents);
    guard?.(options, url.toString());
    /** Only the request is shared: each caller still derives and stores its own token config. */
    const request = shareInFlight(modelsRequests, inFlightKey, async () =>
      axios.get(url.toString(), options),
    );
    const res = await detachOnAbort(request, signal);

    const input = res.data;

    models = extractModelIds(input);
    if (strictDiscovery && !isModelList(models)) {
      throw new Error('Invalid model discovery response');
    }

    if (models.length > 0 && createTokenConfig && inputSchema.safeParse(input).success) {
      const endpointTokenConfig = processModelData(input);
      try {
        const cache = tokenConfigCache();
        await cache.set(tokenKey ?? name, endpointTokenConfig);
        if (modelsCache && cacheKey) {
          await cache.set(getModelCacheTokenConfigKey(cacheKey), endpointTokenConfig);
        }
      } catch (error) {
        logger.warn('[fetchModels] Failed to cache token config:', getSafeErrorMetadata(error));
      }
    }
  } catch (error) {
    if (strictDiscovery || signal?.aborted) {
      throw error;
    }
    const logMessage = `Failed to fetch models from ${azure ? 'Azure ' : ''}${name} API`;
    logAxiosError({ message: logMessage, error: error as Error });
  }

  await cacheModelList(modelsCache, cacheKey, models);

  return models;
}

/** A guarded request has a key of its own, so it never joins or reuses an unguarded one. */
function modelsCacheKey(
  baseURL: string,
  apiKey: string,
  provider?: TEndpoint['provider'],
  bearerAuth = false,
  guarded = false,
): string {
  const key = JSON.stringify([
    baseURL,
    apiKey,
    provider ?? null,
    bearerAuth === true,
    ...(guarded ? ['stored'] : []),
  ]);
  return crypto.createHash('sha256').update(key).digest('hex').slice(0, 32);
}

/** Options for fetching OpenAI models */
export interface GetOpenAIModelsOptions extends CatalogDiscoveryOptions {
  /** User ID for API requests */
  user?: string;
  /** Whether to fetch from Azure */
  azure?: boolean;
  /** OpenAI API key (if not using environment variable) */
  openAIApiKey?: string;
  getUserConnection?: () => Promise<{ apiKey?: string; baseURL?: string }>;
  userBaseURL?: string;
  allowedAddresses?: string[] | null;
  createTokenConfig?: boolean;
  /** Skip MODEL_QUERIES cache (e.g., for user-provided keys) */
  skipCache?: boolean;
  /** Configured custom headers forwarded to the (gateway-fronted) provider */
  headers?: Record<string, string> | null;
  /** User object for resolving header placeholders */
  userObject?: Partial<RequestUser>;
  /** A model list configured for the endpoint; when set, it is returned without discovery. */
  configuredModels?: string[];
}

function resolveOpenAIApiKey(opts: GetOpenAIModelsOptions): string | undefined {
  return opts.openAIApiKey || process.env.OPENAI_API_KEY;
}

/**
 * Fetches models from OpenAI or Azure based on the provided options.
 * @param opts - Options for fetching models
 * @param _models - Fallback models array
 * @returns Promise resolving to array of model IDs
 */
export async function fetchOpenAIModels(
  opts: GetOpenAIModelsOptions,
  _models: string[] = [],
): Promise<string[]> {
  let models = _models.slice() ?? [];
  const apiKey = resolveOpenAIApiKey(opts);
  const openaiBaseURL = 'https://api.openai.com/v1';
  let baseURL = openaiBaseURL;
  const reverseProxyUrl = opts.userBaseURL ?? process.env.OPENAI_REVERSE_PROXY;

  if (opts.azure) {
    if (opts.strictDiscovery) {
      throw new Error('Azure model catalog unavailable');
    }
    return models;
  }

  if (reverseProxyUrl) {
    const normalized = extractBaseURL(reverseProxyUrl);
    if (opts.userBaseURL && !normalized) {
      throw new Error('OpenAI model catalog unavailable');
    }
    baseURL = normalized ?? openaiBaseURL;
  }

  if (baseURL || opts.azure) {
    models = await fetchModels({
      apiKey: apiKey ?? '',
      baseURL,
      azure: opts.azure,
      user: opts.user,
      name: EModelEndpoint.openAI,
      skipCache: opts.skipCache,
      ...(opts.createTokenConfig === false ? { createTokenConfig: false } : {}),
      headers: opts.userBaseURL ? undefined : opts.headers,
      userObject: opts.userObject,
      ...(opts.userBaseURL
        ? { baseURLIsUserProvided: true, allowedAddresses: opts.allowedAddresses }
        : {}),
      ...(opts.strictDiscovery ? { strictDiscovery: true } : {}),
    });
  }

  if (models.length === 0 && !opts.strictDiscovery) {
    return _models;
  }

  if (baseURL === openaiBaseURL) {
    const regex = /(text-davinci-003|gpt-|o\d+|chat-latest)/;
    const excludeRegex = /audio|realtime|^gpt-image-|^chatgpt-image-latest$/;
    models = models.filter((model) => regex.test(model) && !excludeRegex.test(model));
    const instructModels = models.filter((model) => model.includes('instruct'));
    const otherModels = models.filter((model) => !model.includes('instruct'));
    models = otherModels.concat(instructModels);
  }

  return models;
}

/**
 * The model lists an administrator writes in the environment, which take the place of discovery,
 * and `ENDPOINTS`, which decides whose lists are offered.
 */
export function getCatalogSettings(env: NodeJS.ProcessEnv): Record<string, string | undefined> {
  const { ENDPOINTS, OPENAI_MODELS, AZURE_OPENAI_MODELS } = env;
  const { ANTHROPIC_MODELS, GOOGLE_MODELS, BEDROCK_AWS_MODELS } = env;
  return {
    ENDPOINTS,
    OPENAI_MODELS,
    AZURE_OPENAI_MODELS,
    ANTHROPIC_MODELS,
    GOOGLE_MODELS,
    BEDROCK_AWS_MODELS,
  };
}

/**
 * Loads the default models for OpenAI or Azure.
 * @param opts - Options for getting models
 * @returns Promise resolving to array of model IDs
 */
export async function getOpenAIModels(opts: GetOpenAIModelsOptions = {}): Promise<string[]> {
  if (opts.configuredModels) {
    return opts.configuredModels;
  }
  const models = opts.azure
    ? initialModelsConfig[EModelEndpoint.azureOpenAI]
    : defaultModels[EModelEndpoint.openAI];
  const key = opts.azure ? 'AZURE_OPENAI_MODELS' : 'OPENAI_MODELS';
  if (process.env[key]) {
    return splitAndTrim(process.env[key]);
  }

  const userProvidesKey = isUserProvided(resolveOpenAIApiKey(opts));
  if (!opts.strictDiscovery && userProvidesKey) return models;
  const userProvidesURL = !opts.azure && isUserProvided(process.env.OPENAI_REVERSE_PROXY);
  if (opts.strictDiscovery && (userProvidesKey || userProvidesURL)) {
    const connection = await opts.getUserConnection?.();
    const openAIApiKey = connection?.apiKey;
    const userBaseURL = userProvidesURL ? connection?.baseURL : undefined;
    if (!openAIApiKey || isUserProvided(openAIApiKey) || (userProvidesURL && !userBaseURL)) {
      throw new Error('OpenAI model catalog unavailable');
    }
    opts = { ...opts, openAIApiKey, userBaseURL, skipCache: true, createTokenConfig: false };
  }

  return await fetchOpenAIModels(opts, models);
}

/**
 * Fetches models from the Anthropic API.
 * @param opts - Options for fetching models
 * @param _models - Fallback models array
 * @returns Promise resolving to array of model IDs
 */
export async function fetchAnthropicModels(
  opts: {
    user?: string;
    skipCache?: boolean;
    apiKey?: string;
    headers?: Record<string, string> | null;
    userObject?: Partial<RequestUser>;
  } & CatalogDiscoveryOptions = {},
  _models: string[] = [],
): Promise<string[]> {
  let models = _models.slice() ?? [];
  const apiKey = opts.apiKey ?? process.env.ANTHROPIC_API_KEY;
  const anthropicBaseURL = 'https://api.anthropic.com/v1';
  let baseURL = anthropicBaseURL;
  const reverseProxyUrl = process.env.ANTHROPIC_REVERSE_PROXY;

  if (reverseProxyUrl) {
    baseURL = extractBaseURL(reverseProxyUrl) ?? anthropicBaseURL;
  }

  if (!apiKey) {
    if (opts.strictDiscovery) {
      throw new Error('Anthropic model catalog unavailable');
    }
    return models;
  }

  if (baseURL) {
    models = await fetchModels({
      apiKey,
      baseURL,
      user: opts.user,
      name: EModelEndpoint.anthropic,
      tokenKey: EModelEndpoint.anthropic,
      skipCache: opts.skipCache,
      ...(opts.apiKey ? { createTokenConfig: false } : {}),
      headers: opts.headers,
      userObject: opts.userObject,
      ...(opts.strictDiscovery ? { strictDiscovery: true } : {}),
    });
  }

  if (models.length === 0 && !opts.strictDiscovery) {
    return _models;
  }

  return models;
}

/**
 * Gets Anthropic models from environment or API.
 * @param opts - Options for fetching models
 * @returns Promise resolving to array of model IDs
 */
export async function getAnthropicModels(
  opts: {
    user?: string;
    vertexModels?: string[];
    getUserApiKey?: () => Promise<string | undefined>;
    headers?: Record<string, string> | null;
    userObject?: Partial<RequestUser>;
    /** A model list configured for the endpoint; when set, it is returned without discovery. */
    configuredModels?: string[];
  } & CatalogDiscoveryOptions = {},
): Promise<string[]> {
  if (opts.configuredModels) {
    return opts.configuredModels;
  }
  const models = defaultModels[EModelEndpoint.anthropic];

  // Vertex AI models from YAML config take priority
  if (opts.vertexModels && opts.vertexModels.length > 0) {
    return opts.vertexModels;
  }

  if (process.env.ANTHROPIC_MODELS) {
    return splitAndTrim(process.env.ANTHROPIC_MODELS);
  }

  let apiKey: string | undefined;
  if (isUserProvided(process.env.ANTHROPIC_API_KEY)) {
    if (!opts.strictDiscovery) return models;
    apiKey = await opts.getUserApiKey?.();
    if (!apiKey || isUserProvided(apiKey)) {
      throw new Error('Anthropic model catalog unavailable');
    }
  }

  try {
    return await fetchAnthropicModels(apiKey ? { ...opts, apiKey, skipCache: true } : opts, models);
  } catch (error) {
    if (opts.strictDiscovery) {
      throw error;
    }
    logger.error('Error fetching Anthropic models:', error);
    return models;
  }
}

/** Gemini API's OpenAI-compatible base URL, whose `/models` lists what the key can access. */
const GOOGLE_OPENAI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/openai';
/** Only Helium and versioned Gemini IDs have model-specific request rules. */
const GOOGLE_CHAT_MODEL = /^gemini-(?:\d|helium$)/;
const GOOGLE_NON_CHAT_MODEL =
  /-(?:embedding|tts|image|live|audio|transcribe|translate|computer-use)(?:-|$)/i;

export interface GetGoogleModelsOptions extends CatalogDiscoveryOptions {
  /** A model list configured for the endpoint; when set, it is returned without discovery. */
  configuredModels?: string[];
  /** Discover models from the Gemini API when a server `GOOGLE_KEY` is set. */
  fetch?: boolean;
  /** Server Google API key (defaults to `process.env.GOOGLE_KEY` when omitted). */
  apiKey?: string;
  /** Reverse proxy URL that disables direct Gemini discovery (defaults to `process.env.GOOGLE_REVERSE_PROXY` when omitted). */
  reverseProxyUrl?: string;
  /** Comma-separated Google model list override (defaults to `process.env.GOOGLE_MODELS` when omitted). */
  envModels?: string;
  /** Provider model-fetching client (defaults to `fetchModels` when omitted). */
  fetchModels?: (params: FetchModelsParams) => Promise<string[]>;
}

/**
 * Gets Google models from config, environment, or defaults. With `fetch`, Gemini API models the
 * defaults lack are appended; defaults are never removed, since Vertex validates against them too.
 * @param opts - Options for getting models
 * @returns Promise resolving to array of model IDs
 */
export async function getGoogleModels(opts: GetGoogleModelsOptions = {}): Promise<string[]> {
  if (opts.configuredModels) {
    return opts.configuredModels;
  }
  const models = defaultModels[EModelEndpoint.google];
  const envModels = Object.prototype.hasOwnProperty.call(opts, 'envModels')
    ? opts.envModels
    : process.env.GOOGLE_MODELS;
  if (envModels) {
    return splitAndTrim(envModels);
  }

  const rawApiKey = Object.prototype.hasOwnProperty.call(opts, 'apiKey')
    ? opts.apiKey
    : process.env.GOOGLE_KEY;
  const apiKey = rawApiKey?.trim();
  const rawReverseProxy = Object.prototype.hasOwnProperty.call(opts, 'reverseProxyUrl')
    ? opts.reverseProxyUrl
    : process.env.GOOGLE_REVERSE_PROXY;
  if (!opts.fetch || !apiKey || isUserProvided(apiKey) || rawReverseProxy?.trim()) {
    return models;
  }

  const listModels = opts.fetchModels ?? fetchModels;
  const listed = await listModels({
    apiKey,
    baseURL: GOOGLE_OPENAI_BASE_URL,
    name: EModelEndpoint.google,
    createTokenConfig: false,
    ...(opts.strictDiscovery ? { strictDiscovery: true } : {}),
  });
  const chat = listed
    .filter((id): id is string => typeof id === 'string')
    .map((id) => id.replace(/^models\//, ''))
    .filter((id) => GOOGLE_CHAT_MODEL.test(id) && !GOOGLE_NON_CHAT_MODEL.test(id));
  return [...new Set([...models, ...chat])];
}

/**
 * Gets Bedrock models from environment or defaults.
 * @returns Array of model IDs
 */
export function getBedrockModels(): string[] {
  let models = defaultModels[EModelEndpoint.bedrock];
  if (process.env.BEDROCK_AWS_MODELS) {
    models = splitAndTrim(process.env.BEDROCK_AWS_MODELS);
  }
  return models;
}

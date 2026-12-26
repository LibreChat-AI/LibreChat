import { z } from 'zod';
import { ErrorTypes, EModelEndpoint, mapModelToAzureConfig } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type {
  OpenAIPromptCacheRetention,
  ProviderInitializeParams,
  InitializeResultBase,
  OpenAIConfigOptions,
  UserKeyValues,
} from '~/types';
import {
  isStoredAzureGroup,
  getAzureGroupURLs,
  getAzureGroupLabel,
  assertStoredAddress,
  AZURE_INSTANCE_NAME,
  getSharedAzureBaseURL,
  createBlockedAddressError,
  withoutConfiguredHeaders,
} from '~/endpoints/address';
import {
  isEnabled,
  mergeHeaders,
  isUserProvided,
  constructAzureURL,
  checkUserKeyExpiry,
  getAzureCredentials,
  sanitizeModelName,
} from '~/utils';
import { getAzureModelConfig, getOpenAIEndpointParameters } from './parameters';
import { resolveModelTransportTimeouts } from '~/agents/config';
import { resolveEndpointRuntime } from '~/types';
import { validateEndpointURL } from '~/auth';
import { getOpenAIConfig } from './config';

const userAzureCredentials = z.object({
  azureOpenAIApiKey: z.string().min(1),
  azureOpenAIApiInstanceName: z.string().regex(AZURE_INSTANCE_NAME).optional(),
  azureOpenAIApiDeploymentName: z.preprocess(
    (value) => (value === '' ? undefined : value),
    z
      .string()
      .regex(/^[a-z0-9_-][a-z0-9_.-]*$/i)
      .optional(),
  ),
  azureOpenAIApiVersion: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]*$/i)
    .optional(),
});

function parseUserAzureCredentials(value: string) {
  try {
    return userAzureCredentials.parse(JSON.parse(value));
  } catch {
    throw new Error(JSON.stringify({ type: ErrorTypes.INVALID_USER_KEY }));
  }
}

/**
 * Admin-configured base URL for a built-in OpenAI-family endpoint, or `undefined`
 * when the endpoint is served by OpenAI/Azure directly.
 *
 * Read at call time rather than module load so environment changes apply, and
 * shared with callers that must know the endpoint a built-in provider actually
 * talks to before claiming its contract. May be the `user_provided` sentinel,
 * which resolves to a per-user value only after a database read.
 */
export function getBuiltInBaseURL(endpoint?: string | null): string | undefined {
  if (endpoint === EModelEndpoint.openAI) {
    return process.env.OPENAI_REVERSE_PROXY;
  }
  if (endpoint === EModelEndpoint.azureOpenAI) {
    return process.env.AZURE_OPENAI_BASEURL;
  }
  return undefined;
}

/** With user credentials, shared headers are safe only for a fixed Azure origin. */
export function isTrustedAzureEnvURL(baseURL: string | undefined): boolean {
  if (isUserProvided(baseURL)) return false;
  if (!isUserProvided(process.env.AZURE_API_KEY)) return true;
  return hasFixedAzureOrigin(baseURL);
}

export function hasFixedAzureOrigin(baseURL: string | undefined): boolean {
  if (!baseURL) return false;
  const slots = /\$\{(?:INSTANCE_NAME|DEPLOYMENT_NAME)\}/g;
  try {
    const first = new URL(baseURL.replace(slots, 'azure-origin-probe-a'));
    const second = new URL(baseURL.replace(slots, 'azure-origin-probe-b'));
    return (
      (first.protocol === 'https:' || first.protocol === 'http:') && first.origin === second.origin
    );
  } catch {
    return false;
  }
}

/** An endpoint's prompt-cache retention: its own block first, then `endpoints.all`. */
export function getPromptCacheRetention(
  appConfig: AppConfig | undefined,
  endpoint: EModelEndpoint.openAI | EModelEndpoint.azureOpenAI,
): OpenAIPromptCacheRetention | undefined {
  const endpoints = appConfig?.endpoints;
  return endpoints?.[endpoint]?.promptCacheRetention ?? endpoints?.all?.promptCacheRetention;
}

/**
 * Initializes OpenAI options for agent usage. This function always returns configuration
 * options and never creates a client instance (equivalent to optionsOnly=true behavior).
 *
 * @param params - Configuration parameters
 * @returns Promise resolving to OpenAI configuration options
 * @throws Error if API key is missing or user key has expired
 */
export async function initializeOpenAI(
  params: ProviderInitializeParams,
): Promise<InitializeResultBase> {
  const { endpoint, model_parameters, db } = params;
  const { appConfig, user, requestBody } = resolveEndpointRuntime(params);
  const openAIConfig = appConfig?.endpoints?.[EModelEndpoint.openAI];
  const allConfig = appConfig?.endpoints?.all;
  const { PROXY, OPENAI_API_KEY, AZURE_API_KEY } = process.env;

  const { key: expiresAt } = requestBody;
  const modelName = model_parameters?.model as string | undefined;

  const credentials = {
    [EModelEndpoint.openAI]: OPENAI_API_KEY,
    [EModelEndpoint.azureOpenAI]: AZURE_API_KEY,
  };

  const configuredBaseURL = getBuiltInBaseURL(endpoint);

  const userProvidesKey = isUserProvided(credentials[endpoint as keyof typeof credentials]);
  const userProvidesURL = isUserProvided(configuredBaseURL);
  const isAzureOpenAI = endpoint === EModelEndpoint.azureOpenAI;
  const azureConfig = isAzureOpenAI && appConfig?.endpoints?.[EModelEndpoint.azureOpenAI];
  const mappedAzureConfig = azureConfig
    ? mapModelToAzureConfig({
        modelName: modelName || '',
        modelGroupMap: azureConfig.modelGroupMap,
        groupMap: azureConfig.groupMap,
      })
    : null;
  /** The key and the address are a pair: when either is the user's, both come from their record.
   *  A mapped Azure group has its own key and address, so it never reads one. */
  const usesUserRecord = (userProvidesKey || userProvidesURL) && !mappedAzureConfig;

  let userValues: UserKeyValues | null = null;
  if (usesUserRecord) {
    if (expiresAt) {
      checkUserKeyExpiry(expiresAt, endpoint);
    }
    userValues = await db.getUserKeyValues({ userId: user?.id ?? '', name: endpoint });
    if (!userValues?.apiKey) {
      throw new Error(
        JSON.stringify({
          type: ErrorTypes.NO_USER_KEY,
        }),
      );
    }
  }

  let apiKey = usesUserRecord
    ? userValues?.apiKey
    : credentials[endpoint as keyof typeof credentials];
  let baseURL = configuredBaseURL;
  if (mappedAzureConfig) {
    baseURL = mappedAzureConfig.baseURL ?? getSharedAzureBaseURL();
  } else if (userProvidesURL) {
    baseURL = userValues?.baseURL;
  }

  const clientOptions: OpenAIConfigOptions = {
    proxy: PROXY ?? undefined,
    reverseProxyUrl: baseURL || undefined,
    baseURLIsUserProvided: userProvidesURL && usesUserRecord,
    allowedAddresses: appConfig?.endpoints?.allowedAddresses,
    transportTimeouts: resolveModelTransportTimeouts(appConfig?.endpoints?.agents),
    streaming: true,
    ...getOpenAIEndpointParameters(appConfig, endpoint, modelName),
  };

  /**
   * Custom headers are forwarded only when the destination URL is admin-trusted.
   * When the user supplies the base URL, withhold them — they may carry
   * `${SECRET}` gateway values or user/OpenID token placeholders resolved later
   * by `resolveConfigHeaders`, which must not reach a user-controlled endpoint.
   */
  const trustedURL = !userProvidesURL;
  const globalHeaders = trustedURL ? allConfig?.headers : undefined;
  const openAIHeaders = trustedURL
    ? mergeHeaders(allConfig?.headers, openAIConfig?.headers)
    : undefined;

  let isServerless = false;

  if (isAzureOpenAI && azureConfig && mappedAzureConfig) {
    const { azureOptions, baseURL: configBaseURL, headers = {}, serverless } = mappedAzureConfig;
    isServerless = serverless === true;

    /** Keep group and global templates unresolved until the request-time pass,
     *  before user fields are substituted. Azure-managed headers win. */
    clientOptions.headers = { ...headers, ...(clientOptions.headers ?? {}) };
    const { name, group } = getAzureModelConfig(appConfig, endpoint, modelName);
    /** A group without a base URL of its own stays on the environment's when that fixes the host. */
    const isStored =
      group != null &&
      (configBaseURL || !hasFixedAzureOrigin(clientOptions.reverseProxyUrl ?? undefined)) &&
      isStoredAzureGroup(appConfig, name ?? '', group);
    if (isStored) {
      const urls = getAzureGroupURLs(clientOptions.reverseProxyUrl, azureOptions);
      if (urls == null) {
        throw createBlockedAddressError();
      }
      const label = getAzureGroupLabel(name ?? '');
      await assertStoredAddress(label, urls, appConfig?.endpoints?.allowedAddresses);
      clientOptions.storedEndpoint = label;
    }
    const sharedHeaders = isStored
      ? withoutConfiguredHeaders(globalHeaders, appConfig?.config?.endpoints?.all?.headers)
      : globalHeaders;
    if (sharedHeaders) {
      clientOptions.headers = mergeHeaders(sharedHeaders, clientOptions.headers);
    }

    apiKey = azureOptions.azureOpenAIApiKey;
    clientOptions.azure = !isServerless ? azureOptions : undefined;

    if (isServerless) {
      clientOptions.defaultQuery = azureOptions.azureOpenAIApiVersion
        ? { 'api-version': azureOptions.azureOpenAIApiVersion }
        : undefined;

      if (!clientOptions.headers) {
        clientOptions.headers = {};
      }
      clientOptions.headers['api-key'] = apiKey;
    }
  } else if (isAzureOpenAI) {
    clientOptions.azure =
      usesUserRecord && userValues?.apiKey
        ? parseUserAzureCredentials(userValues.apiKey)
        : getAzureCredentials();
    apiKey = clientOptions.azure ? clientOptions.azure.azureOpenAIApiKey : undefined;
    const trustedAzureURL = isTrustedAzureEnvURL(configuredBaseURL);
    if (usesUserRecord && clientOptions.azure && !trustedAzureURL) {
      const options = clientOptions.azure;
      const reverseProxyUrl = clientOptions.reverseProxyUrl;
      if (reverseProxyUrl) {
        clientOptions.reverseProxyUrl = constructAzureURL({
          baseURL: reverseProxyUrl,
          azureOptions: {
            ...options,
            azureOpenAIApiDeploymentName: isEnabled(process.env.AZURE_USE_MODEL_AS_DEPLOYMENT_NAME)
              ? sanitizeModelName(modelName ?? '')
              : options.azureOpenAIApiDeploymentName || modelName,
          },
        });
        clientOptions.baseURLIsUserProvided = true;
      }
      clientOptions.withholdVariables = true;
    }
    // A caller-owned Azure instance must not receive operator headers.
    if (globalHeaders && trustedAzureURL) {
      clientOptions.headers = { ...globalHeaders };
    }
  } else {
    /**
     * Attach admin-configured custom headers for the built-in OpenAI endpoint
     * (endpoint over global `all`). Kept unresolved here so request-body
     * placeholders resolve at request time via `resolveConfigHeaders`.
     */
    if (openAIHeaders) {
      clientOptions.headers = openAIHeaders;
    }
  }

  if (clientOptions.baseURLIsUserProvided && clientOptions.reverseProxyUrl) {
    await validateEndpointURL(
      clientOptions.reverseProxyUrl,
      endpoint,
      appConfig?.endpoints?.allowedAddresses,
    );
  }

  if (!apiKey) {
    throw new Error(`${endpoint} API Key not provided.`);
  }

  const modelOptions = {
    ...(model_parameters ?? {}),
    model: modelName,
    user: user?.id,
  };

  /**
   * Prompt-cache levers.
   */
  const cacheConfig = (isAzureOpenAI ? azureConfig || undefined : openAIConfig) ?? {};

  const finalClientOptions: OpenAIConfigOptions = {
    ...clientOptions,
    requestIdentity: { userId: user?.id, tenantId: user?.tenantId },
    modelOptions,
    promptCacheKeyEnabled: cacheConfig.promptCacheKey ?? allConfig?.promptCacheKey,
    promptCacheScope: cacheConfig.promptCacheScope ?? allConfig?.promptCacheScope,
    promptCacheRetention: getPromptCacheRetention(
      appConfig,
      isAzureOpenAI ? EModelEndpoint.azureOpenAI : EModelEndpoint.openAI,
    ),
  };

  const options: InitializeResultBase = getOpenAIConfig(apiKey, finalClientOptions, endpoint);
  if (clientOptions.azure) {
    options.azureOptions = { ...clientOptions.azure };
  }

  /** Set useLegacyContent for Azure serverless deployments */
  if (isServerless) {
    (options as InitializeResultBase).useLegacyContent = true;
  }

  let streamRate: number | undefined;

  if (isAzureOpenAI && azureConfig) {
    streamRate = azureConfig.streamRate;
  } else if (!isAzureOpenAI && openAIConfig) {
    streamRate = openAIConfig.streamRate;
  }

  if (allConfig?.streamRate != null) {
    streamRate = allConfig.streamRate;
  }

  if (streamRate != null) {
    options.llmConfig._lc_stream_delay = streamRate;
  }

  return options;
}

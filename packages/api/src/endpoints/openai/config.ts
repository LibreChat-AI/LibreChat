import { Providers } from '@librechat/agents';
import { Agent, fetch as undiciFetch } from 'undici';
import { KnownEndpoints, EModelEndpoint, ReasoningParameterFormat } from 'librechat-data-provider';
import type { Dispatcher } from 'undici';
import type * as t from '~/types';
import {
  getGoogleConfig,
  capGoogleMaxOutputTokens,
  stripGeminiFlashBlockedParams,
} from '~/endpoints/google/llm';
import {
  createSSRFSafeAgents,
  createSSRFSafeProxyFetch,
  createSSRFSafeUndiciConnect,
} from '~/auth';
import { getDirectDispatcher, getProxyDispatcher, getProxyUrlForUrl } from '~/utils/proxy';
import { getOpenAILLMConfig, extractDefaultParams, removeReasoningPayload } from './llm';
import { getLLMConfig as getAnthropicLLMConfig } from '~/endpoints/anthropic/llm';
import { constructAzureResponsesURL, getAzureTargetURL } from '~/utils/azure';
import { isOpenAIHost, getStoredTransport } from '~/endpoints/address';
import { withoutOpenAIVariables } from '~/endpoints/environment';
import { mergeHeaders, setLiteralHeader } from '~/utils/headers';
import { rememberOpenAITransport } from './transportIdentity';
import { transformToOpenAIConfig } from './transform';
import { createFetch } from '~/utils/generators';
import { toHeaderText } from '~/utils/env';

type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
type FetchOptions = RequestInit & { dispatcher?: Dispatcher };
type OpenAIConfiguration = NonNullable<t.OpenAIConfiguration>;

const OPENROUTER_DEFAULT_PARAMS = { promptCache: true };

function includesOpenRouter(value?: string | null): boolean {
  return typeof value === 'string' && value.toLowerCase().includes(KnownEndpoints.openrouter);
}

function isPerplexityBaseURL(value?: string | null): boolean {
  if (typeof value !== 'string' || !value) {
    return false;
  }
  try {
    return new URL(value).hostname.toLowerCase() === 'api.perplexity.ai';
  } catch {
    return false;
  }
}

function hasHeaderIgnoreCase(headers: Record<string, string> | undefined, target: string): boolean {
  if (!headers) {
    return false;
  }
  const needle = target.toLowerCase();
  return Object.keys(headers).some((key) => key.toLowerCase() === needle);
}

function getDefaultParams({
  customDefaultParams,
  useOpenRouter,
}: {
  customDefaultParams?: Record<string, unknown>;
  useOpenRouter: boolean;
}): Record<string, unknown> | undefined {
  if (!useOpenRouter) {
    return customDefaultParams;
  }

  return {
    ...OPENROUTER_DEFAULT_PARAMS,
    ...customDefaultParams,
  };
}

function getReasoningFormat({
  customFormat,
  isVercel,
}: {
  customFormat?: ReasoningParameterFormat;
  isVercel: boolean;
}): ReasoningParameterFormat | undefined {
  if (customFormat) {
    return customFormat;
  }
  if (isVercel) {
    return ReasoningParameterFormat.reasoningObject;
  }
  return undefined;
}

function getEffectiveURLPort(baseURL: string): string | null {
  try {
    const parsed = new URL(baseURL);
    if (parsed.port) {
      return parsed.port;
    }
    if (parsed.protocol === 'http:') {
      return '80';
    }
    if (parsed.protocol === 'https:') {
      return '443';
    }
  } catch {
    return null;
  }

  return null;
}

function mergeFetchOptions(configOptions: OpenAIConfiguration, options: FetchOptions): void {
  const currentOptions = (configOptions.fetchOptions ?? {}) as FetchOptions;
  configOptions.fetchOptions = {
    ...currentOptions,
    ...options,
  } as OpenAIConfiguration['fetchOptions'];
}

/**
 * Generates configuration options for creating a language model (LLM) instance.
 * @param apiKey - The API key for authentication.
 * @param options - Additional options for configuring the LLM.
 * @param endpoint - The endpoint name
 * @returns Configuration options for creating an LLM instance.
 */
export function getOpenAIConfig(
  key: string,
  options: t.OpenAIConfigOptions = {},
  endpoint?: string | null,
): t.OpenAIConfigResult {
  const apiKey = typeof key === 'string' ? toHeaderText(key) : key;
  const {
    proxy,
    addParams,
    dropParams,
    defaultQuery,
    directEndpoint,
    streaming = true,
    modelOptions = {},
    inferenceParameters,
    reverseProxyUrl: baseURL,
  } = options;
  const shouldProtectUserBaseURL = options.baseURLIsUserProvided === true && !!baseURL;
  const ssrfAgents = shouldProtectUserBaseURL
    ? createSSRFSafeAgents(options.allowedAddresses)
    : undefined;
  const { storedEndpoint } = options;
  /** An Azure client without a base URL has an address too: the one its instance name stands for. */
  const isStored =
    storedEndpoint != null && !shouldProtectUserBaseURL && (!!baseURL || options.azure != null);
  const isGuarded = shouldProtectUserBaseURL || isStored;

  let llmConfig: t.OAIClientOptions;
  let tools: t.LLMConfigResult['tools'];
  const isAnthropic = options.customParams?.defaultParamsEndpoint === EModelEndpoint.anthropic;
  const isGoogle = options.customParams?.defaultParamsEndpoint === EModelEndpoint.google;
  const isOpenRouter = options.customParams?.defaultParamsEndpoint === KnownEndpoints.openrouter;

  const useOpenRouter =
    !isAnthropic &&
    !isGoogle &&
    (isOpenRouter || includesOpenRouter(baseURL) || includesOpenRouter(endpoint));
  const isVercel =
    !isAnthropic &&
    !isGoogle &&
    ((baseURL && baseURL.includes('ai-gateway.vercel.sh')) ||
      (endpoint != null && endpoint.toLowerCase().includes(KnownEndpoints.vercel)));
  const defaultParams = getDefaultParams({
    customDefaultParams: extractDefaultParams(options.customParams?.paramDefinitions),
    useOpenRouter: Boolean(useOpenRouter),
  });

  let azure =
    options.azure && options.azure.azureOpenAIApiKey
      ? { ...options.azure, azureOpenAIApiKey: toHeaderText(options.azure.azureOpenAIApiKey) }
      : options.azure;
  let headers = options.headers;
  if (isAnthropic) {
    const anthropicResult = getAnthropicLLMConfig(apiKey, {
      modelOptions,
      inferenceParameters,
      proxy: options.proxy,
      reverseProxyUrl: baseURL,
      addParams,
      dropParams,
      defaultParams,
    });
    /** Transform handles addParams/dropParams - it knows about OpenAI params */
    const transformed = transformToOpenAIConfig({
      addParams,
      dropParams,
      llmConfig: anthropicResult.llmConfig,
      fromEndpoint: EModelEndpoint.anthropic,
    });
    llmConfig = transformed.llmConfig;
    tools = anthropicResult.tools;
    if (transformed.configOptions?.defaultHeaders) {
      headers = mergeHeaders(
        headers,
        transformed.configOptions.defaultHeaders as Record<string, string>,
      );
    }
  } else if (isGoogle) {
    const googleResult = getGoogleConfig(
      apiKey,
      {
        modelOptions,
        reverseProxyUrl: baseURL ?? undefined,
        authHeader: true,
        addParams,
        dropParams,
        defaultParams,
      },
      true,
    );
    /**
     * Transform handles addParams/dropParams - it knows about OpenAI params.
     * `getGoogleConfig` already stripped Flash-blocked params from `llmConfig`,
     * but the transform re-applies `addParams`, `defaultParams` and
     * `inferenceParameters` raw, which would undo that; strip them from all three
     * so the model does not receive params it rejects.
     * The transform drops `thinkingConfig`, so a selected thinking level reaches
     * the gateway as `reasoning_effort` instead.
     */
    const resolvedModel = (googleResult.llmConfig as { model?: string }).model;
    const strippedAddParams = stripGeminiFlashBlockedParams(addParams, resolvedModel);
    const googleAddParams =
      strippedAddParams && typeof strippedAddParams.maxOutputTokens === 'number'
        ? {
            ...strippedAddParams,
            maxOutputTokens: capGoogleMaxOutputTokens(
              strippedAddParams.maxOutputTokens,
              resolvedModel ?? '',
            ),
          }
        : strippedAddParams;
    const transformed = transformToOpenAIConfig({
      addParams: googleAddParams,
      dropParams,
      defaultParams: stripGeminiFlashBlockedParams(defaultParams, resolvedModel),
      inferenceParameters: stripGeminiFlashBlockedParams(inferenceParameters, resolvedModel),
      tools: googleResult.tools,
      llmConfig: googleResult.llmConfig,
      fromEndpoint: EModelEndpoint.google,
      reasoningEffort: googleResult.reasoningEffort,
    });
    llmConfig = transformed.llmConfig;
    tools = transformed.tools;
  } else {
    const openaiResult = getOpenAILLMConfig({
      azure,
      apiKey,
      baseURL,
      endpoint,
      directEndpoint,
      streaming,
      addParams,
      dropParams,
      defaultParams,
      inferenceParameters,
      modelOptions,
      useOpenRouter,
      promptCacheKeyEnabled: options.promptCacheKeyEnabled,
      promptCacheScope: options.promptCacheScope,
      promptCacheRetention: options.promptCacheRetention,
      requestIdentity: options.requestIdentity,
      reasoningEfforts: options.reasoningEfforts,
      silent: options.silent,
      reasoningFormat: getReasoningFormat({
        customFormat: options.customParams?.reasoningFormat,
        isVercel: Boolean(isVercel),
      }),
    });
    llmConfig = openaiResult.llmConfig;
    azure = openaiResult.azure;
    tools = openaiResult.tools;
  }

  if (options.customParams?.reasoningFormat === ReasoningParameterFormat.disabled) {
    removeReasoningPayload(llmConfig as Record<string, unknown>);
    if (llmConfig.modelKwargs) {
      removeReasoningPayload(llmConfig.modelKwargs);
    }
  }

  /**
   * Within-run `reasoning_content` replay applies across every param-format
   * branch above (OpenAI / Anthropic / Google gateway modes all resolve to the
   * OpenAI client). `includeReasoningHistory` implies it, since reconstructed
   * history reasoning is only sent when the within-run flag is set.
   */
  if (
    options.customParams?.includeReasoningContent === true ||
    options.customParams?.includeReasoningHistory === true
  ) {
    llmConfig.includeReasoningContent = true;
  }

  let configOptions: NonNullable<t.OpenAIConfiguration> = {};
  let defaultHeaders: Record<string, string> | undefined;
  if (baseURL) {
    configOptions.baseURL = baseURL;
  }
  if (useOpenRouter || isVercel) {
    defaultHeaders = Object.assign(
      {
        'HTTP-Referer': 'https://librechat.ai',
        'X-Title': 'LibreChat',
        'X-OpenRouter-Title': 'LibreChat',
        'X-OpenRouter-Categories': 'general-chat,personal-agent,programming-app',
      },
      headers,
    );
  } else if (isPerplexityBaseURL(baseURL)) {
    defaultHeaders = hasHeaderIgnoreCase(headers, 'x-pplx-integration')
      ? headers
      : Object.assign({ 'X-Pplx-Integration': 'librechat' }, headers);
  } else if (headers) {
    defaultHeaders = headers;
  }
  if (defaultHeaders) {
    configOptions.defaultHeaders = defaultHeaders;
  }

  if (defaultQuery) {
    configOptions.defaultQuery = defaultQuery;
  }

  const transportTimeouts = options.transportTimeouts;
  const transportBaseURL = isGuarded && azure ? getAzureTargetURL(baseURL, azure) : baseURL;
  /** The exact URL a `directEndpoint` posts to, whatever path its client appends. */
  const getDirectTarget = () => (directEndpoint ? (configOptions.baseURL ?? undefined) : undefined);
  const storedTransport = isStored
    ? getStoredTransport({
        endpoint: storedEndpoint,
        url: transportBaseURL ?? '',
        target: getDirectTarget,
        timeouts: transportTimeouts,
        allowedAddresses: options.allowedAddresses,
      })
    : undefined;
  const guardedAzureProxy =
    shouldProtectUserBaseURL && endpoint === EModelEndpoint.azureOpenAI
      ? getProxyUrlForUrl(transportBaseURL ?? undefined)
      : undefined;
  if (storedTransport) {
    mergeFetchOptions(configOptions, storedTransport.fetchOptions);
  } else if (guardedAzureProxy) {
    mergeFetchOptions(configOptions, { redirect: 'error' });
  } else if (shouldProtectUserBaseURL) {
    mergeFetchOptions(configOptions, {
      dispatcher: new Agent({
        ...transportTimeouts,
        connect: createSSRFSafeUndiciConnect(
          options.allowedAddresses,
          getEffectiveURLPort(transportBaseURL ?? baseURL),
        ),
      }),
      redirect: 'error',
    });
  } else if (transportTimeouts != null) {
    const proxyDispatcher = getProxyDispatcher(proxy, transportTimeouts);
    mergeFetchOptions(configOptions, {
      dispatcher: proxyDispatcher ?? getDirectDispatcher(transportTimeouts),
    });
  } else {
    const proxyDispatcher = getProxyDispatcher(proxy);
    if (proxyDispatcher) {
      mergeFetchOptions(configOptions, { dispatcher: proxyDispatcher });
    }
  }

  if (azure && !isAnthropic) {
    const constructAzureResponsesApi = () => {
      if (!llmConfig.useResponsesApi || !azure) {
        return;
      }

      const responsesURL = constructAzureResponsesURL(configOptions.baseURL, azure);
      const urlQuery = Object.fromEntries(responsesURL.searchParams);
      responsesURL.search = '';
      responsesURL.hash = '';
      configOptions.baseURL = responsesURL.toString();

      const headers: Record<string, string> = { ...defaultHeaders };
      setLiteralHeader(headers, 'api-key', apiKey);
      configOptions.defaultHeaders = headers;
      configOptions.defaultQuery = {
        ...urlQuery,
        ...configOptions.defaultQuery,
        'api-version':
          configOptions.defaultQuery?.['api-version'] ?? urlQuery['api-version'] ?? 'preview',
      };
    };

    constructAzureResponsesApi();
  }

  /** Only `OPENAI_ORGANIZATION` is LibreChat's own, for OpenAI at an address the server sets. */
  const isForeign = shouldProtectUserBaseURL || !isOpenAIHost(configOptions.baseURL);
  const withholds =
    options.withholdVariables === true || shouldProtectUserBaseURL || (isStored && isForeign);
  if (process.env.OPENAI_ORGANIZATION && !isAnthropic && !(withholds && isForeign)) {
    configOptions.organization = toHeaderText(process.env.OPENAI_ORGANIZATION);
  }

  if (storedTransport?.fetch) {
    configOptions.fetch = storedTransport.fetch;
  } else if (guardedAzureProxy) {
    configOptions.fetch = createSSRFSafeProxyFetch({
      proxy: guardedAzureProxy,
      target: getDirectTarget,
      timeouts: transportTimeouts,
      allowedAddresses: options.allowedAddresses,
    }) as unknown as Fetch;
  } else if (directEndpoint === true && configOptions?.baseURL != null) {
    const directURL = configOptions.baseURL;
    if (
      transportTimeouts != null ||
      isStored ||
      (shouldProtectUserBaseURL && endpoint === EModelEndpoint.azureOpenAI)
    ) {
      /** Keep the exact URL, but use the same proxy/SSRF/timeout policy as SDK requests. */
      configOptions.fetch = ((_url: string | URL | Request, init?: RequestInit) =>
        undiciFetch(directURL, {
          ...(init as Parameters<typeof undiciFetch>[1]),
          // These options are constructed above with an Undici dispatcher, not another SDK runtime.
          ...(configOptions.fetchOptions as Parameters<typeof undiciFetch>[1]),
        })) as unknown as Fetch;
    } else {
      configOptions.fetch = createFetch({
        directEndpoint,
        reverseProxyUrl: directURL,
        ssrfAgents,
        redirect: shouldProtectUserBaseURL ? 'error' : undefined,
      }) as unknown as Fetch;
    }
  }

  if (withholds) {
    /** The Responses API has no Azure client. */
    const usesAzureClient = !!azure && !isAnthropic && llmConfig.useResponsesApi !== true;
    configOptions = withoutOpenAIVariables(
      configOptions,
      usesAzureClient ? { 'api-key': apiKey } : { authorization: `Bearer ${apiKey}` },
      process.env.OPENAI_CUSTOM_HEADERS,
    );
  }

  rememberOpenAITransport(configOptions, {
    baseURL: configOptions.baseURL,
    proxy: storedTransport?.proxy ?? guardedAzureProxy ?? proxy,
    shouldProtectUserBaseURL: isGuarded,
    directEndpoint,
    allowedAddresses: options.allowedAddresses,
  });

  const result: t.OpenAIConfigResult = {
    llmConfig,
    configOptions,
    tools,
  };
  if (useOpenRouter) {
    result.provider = Providers.OPENROUTER;
  }
  return result;
}

import { logger } from '@librechat/data-schemas';
import { EModelEndpoint } from 'librechat-data-provider';
import type { TModelsConfig } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { CatalogDiscoveryOptions, FetchModelsParams } from '~/endpoints/models';
import type { GetAppConfigOptions } from '~/app/service';
import type { TurnCaller } from '~/agents/scope';
import {
  fetchModels,
  getOpenAIModels,
  getAnthropicModels,
  getGoogleModels,
  getBedrockModels,
} from '~/endpoints/models';
import { getGoogleReverseProxyUrl } from '~/endpoints/google/initialize';
import { getAppConfigOptionsFromUser } from '~/app/service';
import { getSafeErrorMetadata } from '~/utils/errors';
import { isUserProvided } from '~/utils/common';
import { mergeHeaders } from '~/utils/headers';
import { configuredModelList } from './models';
import { extractBaseURL } from '~/utils/url';

type ActiveKey = { userId: string; name: string; activeOnly: true };

export interface CatalogCredentials {
  getUserKey?: (input: ActiveKey) => Promise<string>;
  getUserKeyValues?: (input: ActiveKey) => Promise<Record<string, string>>;
}

type DefaultCatalogOptions = CatalogDiscoveryOptions & {
  credentials?: CatalogCredentials;
  env?: NodeJS.ProcessEnv;
};

function canUseStoredKey(proxy?: string): boolean {
  if (!proxy) return true;
  const base = extractBaseURL(proxy);
  return !!base && URL.canParse(base) && ['http:', 'https:'].includes(new URL(base).protocol);
}

export interface DefaultModelLoaders {
  getOpenAIModels: typeof getOpenAIModels;
  getAnthropicModels: typeof getAnthropicModels;
  getGoogleModels: typeof getGoogleModels;
  getBedrockModels: typeof getBedrockModels;
  fetchModels?: (params: FetchModelsParams) => Promise<string[]>;
}

/** Invoke only the requested provider, retaining the existing discovery/cache path. */
export async function loadDefaultEndpointModels(
  req: TurnCaller,
  appConfig: AppConfig,
  endpoint: string,
  options?: DefaultCatalogOptions,
  loaders: DefaultModelLoaders = {
    getOpenAIModels,
    getAnthropicModels,
    getGoogleModels,
    getBedrockModels,
    fetchModels,
  },
): Promise<TModelsConfig> {
  const env = options?.env ?? process.env;
  const strict = options?.strictDiscovery ? { strictDiscovery: true } : {};
  const userId = req.user?.id;
  const { getUserKey, getUserKeyValues } = options?.credentials ?? {};
  const userKey =
    options?.strictDiscovery && userId
      ? { userId, name: endpoint, activeOnly: true as const }
      : undefined;
  const allHeaders = appConfig.endpoints?.all?.headers;
  const sources: Record<string, () => string[] | Promise<string[]>> = {
    [EModelEndpoint.openAI]: () =>
      loaders.getOpenAIModels({
        user: req.user?.id,
        userObject: req.user,
        headers: mergeHeaders(allHeaders, appConfig.endpoints?.openAI?.headers),
        configuredModels: configuredModelList(appConfig, EModelEndpoint.openAI),
        ...strict,
        ...(userKey &&
        getUserKeyValues &&
        (isUserProvided(process.env.OPENAI_REVERSE_PROXY) ||
          canUseStoredKey(process.env.OPENAI_REVERSE_PROXY))
          ? {
              getUserConnection: () => getUserKeyValues(userKey),
              allowedAddresses: appConfig.endpoints?.allowedAddresses,
            }
          : {}),
      }),
    [EModelEndpoint.anthropic]: () =>
      loaders.getAnthropicModels({
        user: req.user?.id,
        userObject: req.user,
        headers: mergeHeaders(allHeaders, appConfig.endpoints?.anthropic?.headers),
        vertexModels: appConfig.endpoints?.anthropic?.vertexConfig?.modelNames,
        configuredModels: configuredModelList(appConfig, EModelEndpoint.anthropic),
        ...strict,
        ...(userKey && getUserKey && canUseStoredKey(process.env.ANTHROPIC_REVERSE_PROXY)
          ? { getUserApiKey: () => getUserKey(userKey) }
          : {}),
      }),
    [EModelEndpoint.azureOpenAI]: () =>
      loaders.getOpenAIModels({ user: req.user?.id, azure: true, ...strict }),
    [EModelEndpoint.google]: () =>
      loaders.getGoogleModels({
        configuredModels: configuredModelList(appConfig, EModelEndpoint.google),
        fetch: appConfig.endpoints?.google?.fetch,
        apiKey: env.GOOGLE_KEY,
        reverseProxyUrl: getGoogleReverseProxyUrl(appConfig.endpoints?.google?.baseURL, env),
        envModels: env.GOOGLE_MODELS,
        fetchModels: loaders.fetchModels ?? fetchModels,
        ...strict,
      }),
    [EModelEndpoint.bedrock]: () => loaders.getBedrockModels(),
  };
  if (!Object.prototype.hasOwnProperty.call(sources, endpoint)) {
    return {};
  }
  try {
    return { [endpoint]: await sources[endpoint]() };
  } catch (error) {
    if (options?.strictDiscovery) {
      throw error;
    }
    logger.error('Error fetching endpoint models:', getSafeErrorMetadata(error));
    return { [endpoint]: [] };
  }
}

export interface DefaultModelsLoaderDeps {
  getAppConfig: (options: GetAppConfigOptions) => Promise<AppConfig>;
  env:
    | Readonly<Record<string, string | undefined>>
    | (() => Readonly<Record<string, string | undefined>>);
  fetchModels?: (params: FetchModelsParams) => Promise<string[]>;
  getOpenAIModels?: typeof getOpenAIModels;
  getAnthropicModels?: typeof getAnthropicModels;
  getGoogleModels?: typeof getGoogleModels;
  getBedrockModels?: typeof getBedrockModels;
  mergeHeaders?: typeof mergeHeaders;
  getAppConfigOptionsFromUser?: typeof getAppConfigOptionsFromUser;
}

/**
 * Creates the default model loader for all built-in endpoints.
 * Keeps provider orchestration and env resolution in `@librechat/api` so `/api` only wires deps.
 */
export function createDefaultModelsLoader(deps: DefaultModelsLoaderDeps) {
  const loadOpenAI = deps.getOpenAIModels ?? getOpenAIModels;
  const loadAnthropic = deps.getAnthropicModels ?? getAnthropicModels;
  const loadGoogle = deps.getGoogleModels ?? getGoogleModels;
  const loadBedrock = deps.getBedrockModels ?? getBedrockModels;
  const merge = deps.mergeHeaders ?? mergeHeaders;
  const fetch = deps.fetchModels ?? fetchModels;
  const appConfigOptions = deps.getAppConfigOptionsFromUser ?? getAppConfigOptionsFromUser;

  return async function loadDefaultModels(req: TurnCaller): Promise<TModelsConfig> {
    const env = typeof deps.env === 'function' ? deps.env() : deps.env;
    try {
      const appConfig = req.config ?? (await deps.getAppConfig(appConfigOptions(req.user)));
      const vertexConfig = appConfig?.endpoints?.[EModelEndpoint.anthropic]?.vertexConfig;

      const allHeaders = appConfig?.endpoints?.all?.headers;
      const openAIHeaders = merge(
        allHeaders,
        appConfig?.endpoints?.[EModelEndpoint.openAI]?.headers,
      );
      const anthropicHeaders = merge(
        allHeaders,
        appConfig?.endpoints?.[EModelEndpoint.anthropic]?.headers,
      );

      const [openAI, anthropic, azureOpenAI, google, bedrock] = await Promise.all([
        loadOpenAI({
          user: req.user?.id,
          headers: openAIHeaders,
          userObject: req.user,
          configuredModels: configuredModelList(appConfig, EModelEndpoint.openAI),
        }).catch((error: unknown) => {
          logger.error('Error fetching OpenAI models:', error);
          return [];
        }),
        loadAnthropic({
          user: req.user?.id,
          vertexModels: vertexConfig?.modelNames,
          headers: anthropicHeaders,
          userObject: req.user,
          configuredModels: configuredModelList(appConfig, EModelEndpoint.anthropic),
        }).catch((error: unknown) => {
          logger.error('Error fetching Anthropic models:', error);
          return [];
        }),
        loadOpenAI({ user: req.user?.id, azure: true }).catch((error: unknown) => {
          logger.error('Error fetching Azure OpenAI models:', error);
          return [];
        }),
        loadGoogle({
          configuredModels: configuredModelList(appConfig, EModelEndpoint.google),
          fetch: appConfig?.endpoints?.[EModelEndpoint.google]?.fetch,
          apiKey: env.GOOGLE_KEY,
          reverseProxyUrl: getGoogleReverseProxyUrl(
            appConfig?.endpoints?.[EModelEndpoint.google]?.baseURL,
            env,
          ),
          envModels: env.GOOGLE_MODELS,
          fetchModels: fetch,
        }).catch((error: unknown) => {
          logger.error('Error getting Google models:', error);
          return [];
        }),
        Promise.resolve(loadBedrock()).catch((error: unknown) => {
          logger.error('Error getting Bedrock models:', error);
          return [];
        }),
      ]);

      return {
        [EModelEndpoint.openAI]: openAI,
        [EModelEndpoint.google]: google,
        [EModelEndpoint.anthropic]: anthropic,
        [EModelEndpoint.azureOpenAI]: azureOpenAI,
        [EModelEndpoint.bedrock]: bedrock,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error('Error fetching default models:', error);
      throw new Error(`Failed to load default models: ${message}`);
    }
  };
}

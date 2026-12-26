import path from 'path';
import { Providers } from '@librechat/agents';
import { EModelEndpoint, AuthKeys, isSensitiveEnvVar } from 'librechat-data-provider';
import type {
  InitializeResultBase,
  GoogleConfigOptions,
  GoogleCredentials,
  ProviderInitializeParams,
} from '~/types';
import {
  isEnabled,
  loadServiceKey,
  checkUserKeyExpiry,
  mergeHeaders,
  resolveHeaders,
} from '~/utils';
import { resolveUserGoogleCredentials } from './auth';
import { resolveEndpointRuntime } from '~/types';
import { getGoogleTokenConfig } from './pricing';
import { getGoogleConfig } from './llm';

const ENV_PLACEHOLDER_REGEX = /\$\{([^}]+)\}/g;
const UNRESOLVED_ENV_VAR_REGEX = /\$\{[^}]+\}/;

/**
 * Expands each `${VAR}` placeholder independently against `env`, leaving
 * infrastructure secrets (`isSensitiveEnvVar`) and unset variables literal.
 */
function expandEnvPlaceholders(
  value: string,
  env: Readonly<Record<string, string | undefined>>,
): string {
  return value.replace(ENV_PLACEHOLDER_REGEX, (match, name: string) => {
    if (isSensitiveEnvVar(name)) {
      return match;
    }
    const replacement = env[name];
    return replacement ? replacement : match;
  });
}

/**
 * Resolves the configured Google reverse proxy or base URL from `librechat.yaml`
 * (`endpoints.google.baseURL`) with fallback to `GOOGLE_REVERSE_PROXY`.
 * Expands each `${VAR}` placeholder against `env` without throwing on unresolved
 * ones so model discovery still suppresses direct Gemini API calls.
 */
export function getGoogleReverseProxyUrl(
  configBaseURL?: string,
  env: Readonly<Record<string, string | undefined>> = {},
): string | undefined {
  const rawConfig = typeof configBaseURL === 'string' ? configBaseURL.trim() : '';
  if (rawConfig !== '') {
    const resolved = expandEnvPlaceholders(rawConfig, env).trim();
    if (resolved !== '') {
      return resolved;
    }
  }
  const rawEnv =
    typeof env.GOOGLE_REVERSE_PROXY === 'string' ? env.GOOGLE_REVERSE_PROXY.trim() : '';
  return rawEnv || undefined;
}

/**
 * Resolves the Google endpoint base URL for outbound requests from `librechat.yaml`
 * (`endpoints.google.baseURL`) with fallback to `GOOGLE_REVERSE_PROXY`.
 * Expands each `${VAR}` placeholder against `env` and throws when any remain
 * unresolved so requests fail closed instead of falling back to Google's default host.
 */
export function resolveGoogleBaseURL(
  configBaseURL?: string,
  env: Readonly<Record<string, string | undefined>> = {},
): string | undefined {
  const rawConfig = typeof configBaseURL === 'string' ? configBaseURL.trim() : '';
  if (rawConfig !== '') {
    const resolved = expandEnvPlaceholders(rawConfig, env).trim();
    if (UNRESOLVED_ENV_VAR_REGEX.test(resolved)) {
      throw new Error(`Missing Base URL for ${EModelEndpoint.google}.`);
    }
    if (resolved !== '') {
      return resolved;
    }
  }
  const rawEnv =
    typeof env.GOOGLE_REVERSE_PROXY === 'string' ? env.GOOGLE_REVERSE_PROXY.trim() : '';
  return rawEnv || undefined;
}

/**
 * Initializes Google/Vertex AI endpoint configuration.
 * Supports both API key authentication and service account credentials.
 *
 * @param params - Configuration parameters
 * @returns Promise resolving to Google configuration options
 * @throws Error if no valid credentials are provided
 */
export async function initializeGoogle(
  params: ProviderInitializeParams,
): Promise<InitializeResultBase> {
  const { endpoint, model_parameters, db } = params;
  const { appConfig, user, requestBody } = resolveEndpointRuntime(params);
  const { GOOGLE_KEY, GOOGLE_AUTH_HEADER, PROXY } = process.env;
  const isUserProvided = GOOGLE_KEY === 'user_provided';
  const isADC = GOOGLE_KEY === 'ADC';
  const isVertexEndpoint = endpoint === Providers.VERTEXAI;
  const useUserProvidedGoogleKey = !isVertexEndpoint && isUserProvided;
  const { key: expiresAt } = requestBody;

  let userKey = null;
  if (expiresAt && useUserProvidedGoogleKey) {
    checkUserKeyExpiry(expiresAt, EModelEndpoint.google);
  }
  if (useUserProvidedGoogleKey) {
    userKey = await db.getUserKey({ userId: user?.id ?? '', name: EModelEndpoint.google });
  }

  let serviceKey: Record<string, unknown> = {};

  /** Check if GOOGLE_KEY is provided at all (including 'user_provided') */
  const isGoogleKeyProvided =
    !isVertexEndpoint &&
    ((GOOGLE_KEY && GOOGLE_KEY.trim() !== '') || (useUserProvidedGoogleKey && userKey != null));

  if ((isVertexEndpoint || !isGoogleKeyProvided) && loadServiceKey) {
    /** Only attempt to load service key if GOOGLE_KEY is not provided */
    try {
      const serviceKeyPath =
        process.env.GOOGLE_SERVICE_KEY_FILE || path.join(process.cwd(), 'api', 'data', 'auth.json');
      const loadedKey = await loadServiceKey(serviceKeyPath);
      if (loadedKey) {
        serviceKey = loadedKey;
      }
    } catch {
      // Service key loading failed, but that's okay if not required
      serviceKey = {};
    }
  }

  const credentials: GoogleCredentials = useUserProvidedGoogleKey
    ? resolveUserGoogleCredentials(userKey)
    : {
        [AuthKeys.GOOGLE_SERVICE_KEY]: serviceKey,
        ...(!isVertexEndpoint && !isADC && { [AuthKeys.GOOGLE_API_KEY]: GOOGLE_KEY }),
      };

  let clientOptions: GoogleConfigOptions = {};

  /** @type {undefined | TBaseEndpoint} */
  const allConfig = appConfig?.endpoints?.all;
  /** @type {undefined | TBaseEndpoint} */
  const googleConfig = appConfig?.endpoints?.[EModelEndpoint.google];

  if (googleConfig) {
    clientOptions.streamRate = googleConfig.streamRate;
    clientOptions.titleModel = googleConfig.titleModel;
  }

  if (allConfig?.streamRate != null) {
    clientOptions.streamRate = allConfig.streamRate;
  }

  /**
   * Resolve configured Google headers at init (not at request time): the native
   * Google auth header (`GOOGLE_AUTH_HEADER`) is built from the API key in
   * `getGoogleConfig` and lives in the same `customHeaders` map. Resolving the
   * admin templates here — before that key-derived header is added — keeps the
   * key out of placeholder/env expansion (a user-provided `${ENV}` key can't leak
   * server env) while still resolving admin headers (env, user, conversationId).
   * The initialization request body lacks the assistant message id, so
   * `{{LIBRECHAT_BODY_MESSAGEID}}`
   * is the one body placeholder unavailable here.
   */
  const mergedHeaders = mergeHeaders(allConfig?.headers, googleConfig?.headers);
  const headers = mergedHeaders
    ? resolveHeaders({
        headers: mergedHeaders,
        user,
        body: requestBody,
        stripUnresolved: true,
        preserveAgentId: true,
      })
    : undefined;

  clientOptions = {
    reverseProxyUrl: resolveGoogleBaseURL(googleConfig?.baseURL, process.env),
    authHeader: isEnabled(GOOGLE_AUTH_HEADER) ?? undefined,
    proxy: PROXY ?? undefined,
    ...(headers && { headers }),
    modelOptions: model_parameters ?? {},
    forceVertex: (isVertexEndpoint || isADC),
    projectId: (isVertexEndpoint || isADC)
      ? (process.env.VERTEX_PROJECT_ID ??
        process.env.GOOGLE_CLOUD_PROJECT ??
        process.env.GCLOUD_PROJECT ??
        process.env.GOOGLE_PROJECT_ID)
      : undefined,
    ...clientOptions,
  };

  const result = getGoogleConfig(credentials, clientOptions);

  if (clientOptions.streamRate != null) {
    result.llmConfig._lc_stream_delay = clientOptions.streamRate;
  }

  const model = result.llmConfig.model;
  const rates =
    typeof model === 'string'
      ? getGoogleTokenConfig(
          model,
          googleConfig?.tokenConfig,
          result.provider === Providers.VERTEXAI
            ? (result.llmConfig as { location?: string }).location
            : undefined,
        )
      : undefined;
  if (typeof model !== 'string' || !rates) {
    return result;
  }
  // The Developer API SDK reports model IDs without its optional models/ prefix.
  const reportedModel = model.replace(/^models\//, '');
  return { ...result, endpointTokenConfig: { [model]: rates, [reportedModel]: rates } };
}

import path from 'path';
import { Providers } from '@librechat/agents';
import { AuthKeys, AuthType, EModelEndpoint } from 'librechat-data-provider';
import type { SummarizationConfig } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { GoogleServiceKey } from '~/utils/key';
import { usesVertexAI, getVertexCredentialOptions } from '~/endpoints/anthropic/vertex';
import { getLLMConfig as getAnthropicLLMConfig } from '~/endpoints/anthropic/llm';
import { getGoogleConfig } from '~/endpoints/google/llm';
import { isUserProvided } from '~/utils/common';
import { loadServiceKey } from '~/utils/key';

type SummaryParameters = SummarizationConfig['parameters'];
export type Environment = Readonly<Record<string, string | undefined>>;

/** What the client of a summary needs beyond the settings in `summarization.parameters`. */
export interface SummaryClient {
  /** The provider whose client takes these credentials, when it is not the one named. */
  provider?: Providers;
  /** The name the endpoint gives the model, when it has one of its own. */
  model?: string;
  options?: Record<string, unknown>;
}

export type SummaryCredentials =
  | { ok: true; value: SummaryClient }
  | { ok: false; error: { code: 'user_provided' | 'service_key' } };

const AS_CONFIGURED: SummaryCredentials = { ok: true, value: {} };
const PER_USER: SummaryCredentials = { ok: false, error: { code: 'user_provided' } };
const NO_SERVICE_KEY: SummaryCredentials = { ok: false, error: { code: 'service_key' } };

/** The first value that is set: an empty variable is not. */
function firstSet(...values: unknown[]): string | undefined {
  return values.find((value): value is string => typeof value === 'string' && value.trim() !== '');
}

/**
 * The key a summary takes to an address its parameters name: the one set with the address, else the
 * server's own for the endpoint. `undefined` when there is none, or each user enters it.
 */
export function getSummaryKey(
  parameters: SummaryParameters,
  endpointKey: string | undefined,
): string | undefined {
  const key = firstSet(parameters?.apiKey, endpointKey);
  return isUserProvided(key) || /\$\{[^}]+\}/.test(key ?? '') ? undefined : key;
}

/** Whether Anthropic summaries run on the operator's Vertex AI, and not with a key of their own. */
function isAnthropicVertex(appConfig: AppConfig, parameters: SummaryParameters): boolean {
  return (
    usesVertexAI(appConfig.endpoints?.anthropic?.vertexConfig) &&
    firstSet(parameters?.apiKey, parameters?.anthropicApiUrl) == null
  );
}

/** Whether Google summaries have only the service account the Google endpoint falls back to. */
function isGoogleVertex(env: Environment, parameters: SummaryParameters): boolean {
  const { GOOGLE_KEY, GOOGLE_API_KEY } = env;
  return firstSet(parameters?.apiKey, parameters?.baseUrl, GOOGLE_KEY, GOOGLE_API_KEY) == null;
}

/**
 * The Google service account a run's summaries need, loaded once, before its agents are set up.
 * `undefined` when none needs it or it does not load.
 */
export async function loadSummaryServiceKey({
  env,
  agents,
  appConfig,
  summarization,
}: {
  env: Environment;
  agents: readonly { endpoint?: string | null; subagents?: { enabled?: boolean } | null }[];
  appConfig: AppConfig | undefined;
  summarization: SummarizationConfig | undefined;
}): Promise<GoogleServiceKey | undefined> {
  const { provider, parameters, enabled } = summarization ?? {};
  const isOwnEndpoint = agents.every(
    (agent) => agent.endpoint === provider && agent.subagents?.enabled !== true,
  );
  if (!appConfig || enabled === false || isOwnEndpoint) {
    return undefined;
  }
  const name = provider?.toLowerCase();
  let source: string | undefined;
  if (name === EModelEndpoint.anthropic && isAnthropicVertex(appConfig, parameters)) {
    const { vertexConfig } = appConfig.endpoints?.anthropic ?? {};
    source = getVertexCredentialOptions(vertexConfig).serviceKeyFile;
  } else if (name !== EModelEndpoint.google || !isGoogleVertex(env, parameters)) {
    return undefined;
  }
  const key = await loadServiceKey(
    source || env.GOOGLE_SERVICE_KEY_FILE || path.join(process.cwd(), 'api', 'data', 'auth.json'),
  );
  return key ?? undefined;
}

function getAnthropicCredentials({
  env,
  model,
  headers,
  appConfig,
  parameters,
  serviceKey,
}: SummaryTarget): SummaryCredentials {
  const { ANTHROPIC_API_KEY, ANTHROPIC_REVERSE_PROXY, PROXY } = env;
  if (!isAnthropicVertex(appConfig, parameters)) {
    return isUserProvided(firstSet(parameters?.apiKey, ANTHROPIC_API_KEY))
      ? PER_USER
      : AS_CONFIGURED;
  }
  if (!serviceKey) {
    return NO_SERVICE_KEY;
  }
  const { vertexConfig } = appConfig.endpoints?.anthropic ?? {};
  try {
    const { llmConfig } = getAnthropicLLMConfig(
      { [AuthKeys.GOOGLE_SERVICE_KEY]: serviceKey },
      {
        headers,
        vertexConfig,
        proxy: PROXY,
        modelOptions: { model },
        reverseProxyUrl: ANTHROPIC_REVERSE_PROXY,
        vertexOptions: vertexConfig && {
          region: vertexConfig.region,
          projectId: vertexConfig.projectId,
        },
      },
    );
    const { createClient } = llmConfig;
    return { ok: true, value: { model: llmConfig.model, options: { createClient } } };
  } catch {
    /** The deployment name of the model cannot be used, and no other address may take its place. */
    return NO_SERVICE_KEY;
  }
}

function getGoogleCredentials({
  env,
  model,
  parameters,
  serviceKey,
}: SummaryTarget): SummaryCredentials {
  const { GOOGLE_KEY, GOOGLE_API_KEY } = env;
  const serverKeys = [GOOGLE_KEY, GOOGLE_API_KEY].filter((value) => !isUserProvided(value));
  const apiKey = firstSet(parameters?.apiKey, ...serverKeys);
  if (isUserProvided(apiKey) || (!apiKey && serverKeys.length < 2)) {
    return PER_USER;
  }
  if (apiKey) {
    return { ok: true, value: { options: { apiKey } } };
  }
  if (!isGoogleVertex(env, parameters)) {
    return AS_CONFIGURED;
  }
  if (!serviceKey?.project_id) {
    return NO_SERVICE_KEY;
  }
  const { provider, llmConfig } = getGoogleConfig(
    { [AuthKeys.GOOGLE_SERVICE_KEY]: serviceKey },
    { modelOptions: { model } },
  );
  const { authOptions, location, endpoint } = llmConfig as Record<string, unknown>;
  return {
    ok: true,
    value: { provider, options: { authOptions, location, ...(endpoint != null && { endpoint }) } },
  };
}

/**
 * Whether the client can use credentials of the server while users enter some of the endpoint's. Its
 * order: a bearer token, a complete pair of static keys, the default AWS chain. The chain may end at
 * an instance role or a profile file, which no variable shows, so it is left to find out. Without a
 * region the client reads itself it never started, so there is no working setup to keep.
 */
function canUseServerCredentials(env: Environment, parameters: SummaryParameters): boolean {
  if (firstSet(parameters?.region, env.AWS_DEFAULT_REGION) == null) {
    return false;
  }
  const id = parameters?.bedrockApiKey ?? env.BEDROCK_AWS_ACCESS_KEY_ID;
  const secret = parameters?.bedrockApiSecret ?? env.BEDROCK_AWS_SECRET_ACCESS_KEY;
  if (firstSet(env.AWS_BEARER_TOKEN_BEDROCK) || !id || !secret) {
    return true;
  }
  const session = parameters?.bedrockApiSessionToken ?? env.BEDROCK_AWS_SESSION_TOKEN;
  return ![id, secret, session].some((value) => value === AuthType.USER_PROVIDED);
}

const staticKeys = ['bedrockApiKey', 'bedrockApiSecret', 'bedrockApiSessionToken'];
const profile = ['profile'];

/** The SDK consults static keys and then the profile only in the absence of a selected identity. */
export function getBedrockSummaryOptions(
  env: Environment,
  parameters: SummaryParameters,
  client?: Record<string, unknown>,
): string[] | undefined {
  if (parameters?.bedrockBearerToken) {
    return undefined;
  }
  if (parameters?.bedrockApiKey && parameters.bedrockApiSecret) {
    return staticKeys;
  }
  if (
    client?.client ||
    client?.credentials ||
    (client?.bedrockBearerToken ?? env.AWS_BEARER_TOKEN_BEDROCK)
  ) {
    return undefined;
  }
  const id = parameters?.bedrockApiKey ?? env.BEDROCK_AWS_ACCESS_KEY_ID;
  const secret = parameters?.bedrockApiSecret ?? env.BEDROCK_AWS_SECRET_ACCESS_KEY;
  return id && secret ? staticKeys : profile;
}

/** A complete summary sign-in replaces the agent's credentials and the SDK's defaults. */
export function getBedrockSummaryAuth(env: Environment, parameters: SummaryParameters) {
  const { bedrockBearerToken, bedrockApiKey, bedrockApiSecret } = parameters ?? {};
  if (!firstSet(bedrockBearerToken) && !(firstSet(bedrockApiKey) && firstSet(bedrockApiSecret))) {
    return undefined;
  }
  return {
    /** Empty, so the client reads none from the environment. Explicit parameters replace these. */
    bedrockApiSessionToken: '',
    bedrockBearerToken: '',
    ...(firstSet(env.AWS_BEARER_TOKEN_BEDROCK) && !firstSet(bedrockBearerToken)
      ? { clientOptions: { authSchemePreference: ['sigv4'] } }
      : {}),
  };
}

/** The client itself reads the static `BEDROCK_AWS_*` keys, and then the default AWS chain. */
function getBedrockCredentials({ env, parameters }: SummaryTarget): SummaryCredentials {
  const {
    AWS_DEFAULT_REGION,
    BEDROCK_AWS_PROFILE,
    BEDROCK_AWS_BEARER_TOKEN,
    BEDROCK_AWS_ACCESS_KEY_ID,
    BEDROCK_AWS_SESSION_TOKEN,
    BEDROCK_AWS_DEFAULT_REGION,
    BEDROCK_AWS_SECRET_ACCESS_KEY,
  } = env;
  const region = firstSet(AWS_DEFAULT_REGION) ? undefined : firstSet(BEDROCK_AWS_DEFAULT_REGION);
  const options: Record<string, unknown> = region ? { region } : {};
  const auth = getBedrockSummaryAuth(env, parameters);
  if (auth) {
    return { ok: true, value: { options: { ...options, ...auth } } };
  }
  const isPerUser = [
    BEDROCK_AWS_BEARER_TOKEN,
    BEDROCK_AWS_ACCESS_KEY_ID,
    BEDROCK_AWS_SESSION_TOKEN,
    BEDROCK_AWS_SECRET_ACCESS_KEY,
  ].some(isUserProvided);
  if (isPerUser) {
    /** Without the endpoint's profile, which would move a working setup to another AWS account. */
    return canUseServerCredentials(env, parameters) ? AS_CONFIGURED : PER_USER;
  }
  if (firstSet(BEDROCK_AWS_BEARER_TOKEN)) {
    options.bedrockBearerToken = BEDROCK_AWS_BEARER_TOKEN;
  } else if (firstSet(BEDROCK_AWS_PROFILE)) {
    options.profile = BEDROCK_AWS_PROFILE;
  }
  return { ok: true, value: { options } };
}

export interface SummaryTarget {
  env: Environment;
  provider: string;
  model: string;
  appConfig: AppConfig;
  parameters: SummaryParameters;
  /** The address the summary goes to, when it is not the provider's own. */
  address?: string;
  /** The headers a normal request to the endpoint carries. */
  headers?: Record<string, string>;
  serviceKey?: GoogleServiceKey;
}

/**
 * The credentials of the built-in endpoint a summary goes to, for an agent on another provider: the
 * SDK builds that client from these options alone, and by itself reads other variables than the
 * endpoint does. Refused when each user enters them, which takes a database read to resolve, unless
 * the Google or Bedrock client can use credentials of the server instead.
 */
export function resolveSummaryCredentials(target: SummaryTarget): SummaryCredentials {
  if (isUserProvided(target.address)) {
    return PER_USER;
  }
  switch (target.provider) {
    case Providers.OPENAI:
      return isUserProvided(firstSet(target.parameters?.apiKey, target.env.OPENAI_API_KEY))
        ? PER_USER
        : AS_CONFIGURED;
    case Providers.ANTHROPIC:
      return getAnthropicCredentials(target);
    case Providers.GOOGLE:
      return getGoogleCredentials(target);
    case Providers.BEDROCK:
      return getBedrockCredentials(target);
    default:
      return AS_CONFIGURED;
  }
}

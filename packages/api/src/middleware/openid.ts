import { logger } from '@librechat/data-schemas';
import {
  Constants,
  fileConfig,
  EModelEndpoint,
  EToolResources,
  mergeFileConfig,
  splitMCPToolKey,
  isEphemeralAgentId,
  extractEnvVariable,
  normalizeEndpointName,
  buildServerNameAliases,
} from 'librechat-data-provider';
import type {
  Agent,
  TConversation,
  TEndpointOption,
  TEphemeralAgent,
} from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { NextFunction, Response } from 'express';
import type { OpenIDRequest, TokenPreference } from '~/auth/openid/types';
import type { OpenIDSessionRefreshService } from '~/auth/openid/session';
import type { RequestUser, ServerRequest } from '~/types/http';
import type { UpstreamTokenProvider } from '~/mcp/oauth/obo';
import type { LoadAddedAgentDeps } from '~/agents/added';
import type { ParsedServerConfig } from '~/mcp/types';
import {
  extractOpenIDTokenInfo,
  isIdTokenCurrent,
  isOpenIDTokenValid,
  OpenIDReauthRequiredError,
} from '~/utils/oidc';
import {
  bindUpstreamTokens,
  readUpstreamTokens,
  refuseUpstreamTokens,
} from '~/auth/openid/upstream';
import { getUploadExtractedTextPlan, UPLOAD_EXTRACTED_TEXT_PLANS } from '~/protection/files';
import { getBuiltInBaseURL, isTrustedAzureEnvURL } from '~/endpoints/openai/initialize';
import { mergeHeaders, filterUnshadowedHeaders } from '~/utils/headers';
import { loadAddedAgent, resolveAddedModel } from '~/agents/added';
import { isRetryableOboExchangeError } from '~/mcp/oauth/obo';
import { MCPAuthenticationRefreshError } from '~/mcp/errors';
import { normalizeSpeechApiKey } from '~/files/speech';
import { resolveConfigSecret } from '~/admin/secrets';
import { getSafeErrorMetadata } from '~/utils/errors';
import { needsOpenIDAccessToken } from '~/utils/env';
import { removeStagedUpload } from '~/files/staging';
import { readTurnKind } from '~/agents/chat/origin';
import { getOpenIDCredential } from '~/mcp/utils';
import { isUserProvided } from '~/utils/common';

type Endpoints = NonNullable<AppConfig['endpoints']>;

/** A model the turn will call, and the endpoint that serves it. */
type Target = { endpoint: string; model?: string };

/** `buildEndpointOption` also carries the added conversation of a multi-response turn. */
type TurnOption = Partial<TEndpointOption> & {
  addedConvo?: TConversation | null;
};

/** The request cache of the added conversation's saved agent, read by `loadAddedAgent`. */
type TurnRequest = ServerRequest &
  Pick<OpenIDRequest, 'session'> & {
    body: { ephemeralAgent?: TEphemeralAgent; spec?: string | null };
    resolvedAddedAgent?: Agent | null;
  };

export interface OpenIDTokenRefreshDeps
  extends Pick<OpenIDSessionRefreshService, 'createOpenIDSessionTokenProvider'>,
    Required<Pick<LoadAddedAgentDeps, 'getAccessibleMCPServers'>> {
  /** Reads a saved agent the access check did not cache, as `loadAddedAgent` does. */
  getAgent: (filter: { id: string }) => Promise<Agent | null>;
}

// A 401 makes the trigger host renew its own JWT, which cannot restore a queued browser session.
// Keep this status on the error so deferred child and skill initialization also stop retrying.
class QueuedReauthRequiredError extends OpenIDReauthRequiredError {
  readonly statusCode = 403;
  readonly code = 'OPENID_REAUTH_REQUIRED';
}

const REAUTH_MESSAGE =
  'The OpenID session could not provide a current access token for the model request. Please sign in again.';
const SPEECH_REAUTH_MESSAGE =
  'The OpenID session could not provide a current access token for the speech request. Please sign in again.';

async function refreshSessionAccessToken({
  req,
  res,
  user,
  createOpenIDSessionTokenProvider,
  logMessage,
  reauthMessage,
}: {
  req: ServerRequest;
  res: Response;
  user: RequestUser;
  createOpenIDSessionTokenProvider: OpenIDSessionRefreshService['createOpenIDSessionTokenProvider'];
  logMessage: string;
  reauthMessage: string;
}): Promise<OpenIDReauthRequiredError | null> {
  let tokens;
  try {
    tokens = await createOpenIDSessionTokenProvider({
      req,
      res,
      user,
      tokenPreference: 'access_token',
    })();
  } catch (error) {
    logger.warn(logMessage, getSafeErrorMetadata(error));
    const reauthError = new OpenIDReauthRequiredError(reauthMessage);
    reauthError.cause = error;
    return reauthError;
  }

  if (tokens?.access_token) {
    user.federatedTokens = {
      access_token: tokens.access_token,
      id_token: tokens.id_token ?? user.federatedTokens?.id_token,
      refresh_token: tokens.refresh_token ?? user.federatedTokens?.refresh_token,
      expires_at: tokens.expires_at,
    };
  }
  if (!isOpenIDTokenValid(extractOpenIDTokenInfo(user))) {
    return new OpenIDReauthRequiredError(reauthMessage);
  }
  return null;
}

/**
 * The header templates a request to the target resolves, merged as its endpoint initializer merges
 * them: an endpoint's own headers override the shared `endpoints.all` ones, Bedrock sends none,
 * custom endpoints send only their own, and none of these reach a user-provided base URL except an
 * Azure group's.
 */
function getTargetHeaders(
  endpoints: Endpoints,
  { endpoint, model }: Target,
): Record<string, string> | undefined {
  const trusted = !isUserProvided(getBuiltInBaseURL(endpoint));
  const shared = trusted ? endpoints.all?.headers : undefined;
  switch (endpoint) {
    case EModelEndpoint.openAI:
      return trusted ? mergeHeaders(shared, endpoints.openAI?.headers) : undefined;
    case EModelEndpoint.anthropic:
    case EModelEndpoint.google:
      return mergeHeaders(shared, endpoints[endpoint]?.headers);
    case EModelEndpoint.azureOpenAI: {
      const azure = endpoints.azureOpenAI;
      const group = model ? azure?.modelGroupMap?.[model]?.group : undefined;
      if (group && azure?.groupMap?.[group]) {
        return mergeHeaders(shared, azure.groupMap[group].additionalHeaders);
      }
      return isTrustedAzureEnvURL(getBuiltInBaseURL(endpoint)) ? shared : undefined;
    }
    case EModelEndpoint.bedrock:
      return undefined;
    default: {
      const name = normalizeEndpointName(endpoint);
      const config = endpoints.custom?.find(
        (custom) => normalizeEndpointName(custom.name) === name,
      );
      return isUserProvided(extractEnvVariable(config?.baseURL ?? ''))
        ? undefined
        : config?.headers;
    }
  }
}

/** Browser requests already carry the ID token. A request that has to ask for its tokens must
 * load it even when the model forwards only the ID token. The header resolver checks its expiry. */
function headerCredential(
  headers: Record<string, string> | undefined,
  asks: boolean,
): TokenPreference | undefined {
  if (
    asks &&
    Object.values(headers ?? {}).some(
      (value) =>
        typeof value === 'string' &&
        extractEnvVariable(value)?.includes('{{LIBRECHAT_OPENID_ID_TOKEN}}'),
    )
  )
    return 'id_token';
  if (needsOpenIDAccessToken(headers)) return 'access_token';
}

function allHeaders(endpoints: Endpoints): (Record<string, string> | undefined)[] {
  return [
    endpoints.all?.headers,
    endpoints.openAI?.headers,
    endpoints.anthropic?.headers,
    endpoints.google?.headers,
    ...Object.values(endpoints.azureOpenAI?.groupMap ?? {}).map(
      (group) => group?.additionalHeaders,
    ),
    ...(endpoints.custom ?? []).map((config) => config.headers),
  ];
}

function anyForwardsOpenIDToken(endpoints: Endpoints, asks: boolean): boolean {
  return allHeaders(endpoints).some((headers) => headerCredential(headers, asks) != null);
}

/** Whether any model endpoint is configured to be sent the user's ID token. */
export function forwardsIdToken(endpoints: Endpoints): boolean {
  return allHeaders(endpoints).some((headers) => headerCredential(headers, true) === 'id_token');
}

/**
 * Where a turn asks for tokens its request does not carry: the browser session a queued turn was
 * sent from, or the web process, for a person whose turn runs in another one.
 */
function readTurnTokens(req: TurnRequest): UpstreamTokenProvider | undefined {
  const kind = readTurnKind(req);
  if (kind !== 'queued' && kind !== 'user') return undefined;
  const source = readUpstreamTokens(req, req.user);
  return source === refuseUpstreamTokens ? undefined : source;
}

/**
 * The added conversation's saved agent, read once per request. The agent access check caches it on
 * `req.resolvedAddedAgent`, except for administrators; a read here fills that cache, so
 * `loadAddedAgent` reuses the agent when the turn starts. A failed read is not an absent agent: it
 * rejects, so the request ends at the error handler before the turn is accepted.
 */
async function resolveAddedAgent(
  req: TurnRequest,
  id: string,
  getAgent: OpenIDTokenRefreshDeps['getAgent'],
): Promise<Agent | null> {
  if (req.resolvedAddedAgent) {
    return req.resolvedAddedAgent;
  }
  const agent = await getAgent({ id });
  if (agent) {
    req.resolvedAddedAgent = agent;
  }
  return agent;
}

/**
 * The models the user picked for this turn: the agent's, and the added conversation's, which is a
 * saved agent or an endpoint and model of its own, resolved as `loadAddedAgent` will resolve it.
 * The agent is the promise `buildEndpointOption` started, so reading it costs no extra query.
 */
async function getTurnTargets(
  req: TurnRequest,
  getAgent: OpenIDTokenRefreshDeps['getAgent'],
  getServers: () => ReturnType<OpenIDTokenRefreshDeps['getAccessibleMCPServers']>,
  credential?: (server: ParsedServerConfig) => TokenPreference | undefined,
  child?: Agent,
) {
  const option = req.body?.endpointOption as TurnOption | undefined;
  const added = child ? undefined : option?.addedConvo;
  const savedAgentId =
    added?.agent_id && !isEphemeralAgentId(added.agent_id) ? added.agent_id : undefined;
  const [agent, addedAgent] = await Promise.all([
    child ?? option?.agent,
    savedAgentId ? resolveAddedAgent(req, savedAgentId, getAgent) : undefined,
  ]);
  const targets: Target[] = [];
  const summary = readTurnTokens(req) ? req.config?.summarization : undefined;
  const add = (endpoint?: string | null, model?: string | null) => {
    if (endpoint) {
      targets.push({ endpoint, model: model ?? undefined });
      if (summary && summary.enabled !== false && (summary.provider || summary.model)) {
        targets.push({
          endpoint: summary.provider ?? endpoint,
          model: summary.model ?? model ?? undefined,
        });
      }
    }
  };
  add(agent?.provider, agent?.model);
  if (savedAgentId) {
    add(addedAgent?.provider, addedAgent?.model);
  } else if (added) {
    add(added.endpoint, resolveAddedModel(added, req.config?.modelSpecs));
  }
  const user = req.user;
  if (!credential || !user?.id) {
    return { targets, mcp: undefined };
  }

  /** An added model spec can pin different servers. Keep its selection rules, but leave
   * the tools unexpanded. Only the server configuration matters here. */
  const pane =
    added && !savedAgentId
      ? await loadAddedAgent(
          {
            req: { user, body: req.body, config: { ...req.config } },
            conversation: added,
            primaryAgent: agent,
          },
          { getAgent, getAccessibleMCPServers: getServers, getMCPServerTools: async () => null },
        )
      : addedAgent;
  const tools = [...(agent?.tools ?? []), ...(pane?.tools ?? [])];
  if (!tools.some((tool) => tool.includes(Constants.mcp_delimiter))) {
    return { targets, mcp: undefined };
  }
  const servers = await getServers();
  const raw = Object.keys(servers);
  const aliases = buildServerNameAliases(raw);
  /** Legacy keys use raw names, which can themselves contain the MCP delimiter. */
  const names = [...raw, ...aliases.keys()];
  let mcp: TokenPreference | undefined;
  for (const tool of tools) {
    const [toolName, name] = splitMCPToolKey(tool, names);
    if (name == null || toolName === Constants.mcp_server) continue;
    const server = servers[aliases.get(name) ?? name];
    if (!server) continue;
    mcp = credential(server) ?? mcp;
    if (mcp === 'id_token') break;
  }
  return { targets, mcp };
}

/**
 * Makes the user's OpenID access token current before an agent turn is accepted, when an endpoint
 * the turn uses forwards it in a header or an OBO tool needs a lapsed session restored.
 * `req.user.federatedTokens` holds what the OpenID strategy
 * read from the session at authentication, and the header resolver refuses an expired or missing
 * access token only once the turn is running. The session reuses its live token or refreshes it
 * through the IdP, as for MCP bearer headers; when it cannot, the request ends with a 401 before
 * the turn starts, so the client refreshes its session and retries. A queued turn, and a person's
 * that runs in another process, have a separate source bound at admission. Model and MCP templates
 * need a snapshot before substitution. OBO exchanges still fetch the live session at tool invocation.
 */
export function createOpenIDTokenRefresh(deps: OpenIDTokenRefreshDeps) {
  return async function refreshOpenIDToken(
    req: TurnRequest,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    const user = req.user;
    const endpoints = req.config?.endpoints;
    const source = readTurnTokens(req);
    /** The browser renews its session and asks again. No one is there to do that for a queued turn. */
    const isPerson = readTurnKind(req) === 'user';
    if (user == null || (!source && req.authStrategy !== 'openidJwt')) {
      return next();
    }
    let check: ((server: ParsedServerConfig) => TokenPreference | undefined) | undefined;
    if (source && !user.federatedTokens?.access_token) {
      check = getOpenIDCredential;
    } else if (
      !source &&
      (readUpstreamTokens(req, user) || (req.session != null && !req.session.openidTokens))
    ) {
      // A still-valid ID bearer can outlive the session that supplies OBO's access token.
      check = (server) => (server.obo != null ? 'access_token' : undefined);
    }
    const forwards = endpoints != null && anyForwardsOpenIDToken(endpoints, !!source);
    const tokenInfo = forwards ? extractOpenIDTokenInfo(user) : null;
    const needsHeader = endpoints != null && tokenInfo != null && !isOpenIDTokenValid(tokenInfo);
    if (!check && !needsHeader) {
      return next();
    }
    let catalog: ReturnType<typeof deps.getAccessibleMCPServers> | undefined;
    const getServers = () => (catalog ??= deps.getAccessibleMCPServers(user.id, user.role));
    const requirement = async (child?: Agent) => {
      const turn = await getTurnTargets(req, deps.getAgent, getServers, check, child);
      let required = turn.mcp;
      if (endpoints && (needsHeader || child)) {
        for (const target of turn.targets) {
          if (required === 'id_token') break;
          required = headerCredential(getTargetHeaders(endpoints, target), !!source) ?? required;
        }
      }
      return required;
    };

    const ready = (required: TokenPreference) => {
      const current = extractOpenIDTokenInfo(user);
      return isOpenIDTokenValid(current) && (required !== 'id_token' || isIdTokenCurrent(current));
    };
    const reauthRequired = (cause?: unknown) => {
      const Failure = isPerson ? OpenIDReauthRequiredError : QueuedReauthRequiredError;
      return Object.assign(new Failure(REAUTH_MESSAGE), { cause });
    };
    const hydrate = async (required: TokenPreference) => {
      if (!source) {
        const error = await refreshSessionAccessToken({
          req,
          res,
          user,
          createOpenIDSessionTokenProvider: deps.createOpenIDSessionTokenProvider,
          logMessage: '[refreshOpenIDToken] OpenID session refresh failed before the model request',
          reauthMessage: REAUTH_MESSAGE,
        });
        if (error) throw error;
        return;
      }

      let tokens;
      try {
        tokens = await source();
        // Access and ID tokens can expire independently. Only renew an ID token a template needs.
        if (
          required === 'id_token' &&
          tokens &&
          !isIdTokenCurrent(extractOpenIDTokenInfo({ provider: 'openid', federatedTokens: tokens }))
        ) {
          tokens = await source({ forceRefresh: true });
        }
      } catch (error) {
        logger.warn(
          '[refreshOpenIDToken] OpenID session refresh failed before the model request',
          getSafeErrorMetadata(error),
        );
        if (isRetryableOboExchangeError(error)) {
          throw new MCPAuthenticationRefreshError(error);
        }
        throw reauthRequired(error);
      }

      if (tokens?.access_token) {
        user.federatedTokens = {
          access_token: tokens.access_token,
          id_token: tokens.id_token,
          expires_at: tokens.expires_at,
        };
      }
      if (!ready(required)) {
        throw reauthRequired();
      }
    };

    if (source && check) {
      // Siblings share the request user. Serialize snapshot updates so an older access-only
      // read cannot overwrite a newer ID-token renewal. OBO always calls the live provider.
      let pending = Promise.resolve();
      bindUpstreamTokens(req, user.id, source, async (child) => {
        const required = await requirement(child);
        if (!required) return;
        const ensure = async () => {
          if (!ready(required)) await hydrate(required);
        };
        // A failed sibling reports its own error and leaves later attempts free to retry.
        pending = pending.then(ensure, ensure);
        return pending;
      });
    }
    try {
      const required = await requirement();
      if (required) {
        await hydrate(required);
      } else if (isPerson && source && forwards && !ready('access_token')) {
        /** For a title or a memory step, which goes without the token as it would with none. */
        await hydrate('access_token').catch(() => undefined);
      }
    } catch (error) {
      if (error instanceof QueuedReauthRequiredError) {
        res.status(error.statusCode).json({ code: error.code, message: error.message });
        return;
      }
      return next(error);
    }
    next();
  };
}

export type SpeechOpenIDRefreshTarget = 'tts' | 'stt';

export interface SpeechOpenIDTokenRefreshDeps
  extends Pick<OpenIDSessionRefreshService, 'createOpenIDSessionTokenProvider'> {
  target: SpeechOpenIDRefreshTarget;
}

export interface UploadSpeechOpenIDRefreshParams
  extends Pick<OpenIDSessionRefreshService, 'createOpenIDSessionTokenProvider'> {
  req: ServerRequest;
  res: Response;
  endpoint?: string;
  toolResource?: string;
  ocrConfigured: boolean;
  ragConfigured: boolean;
}

function speechSchemaNeedsOpenIDAccessToken(
  schema: { apiKey?: string; headers?: Record<string, string | undefined> } | undefined,
  contentType: string,
): boolean {
  if (schema?.headers == null) {
    return false;
  }
  const apiKey = normalizeSpeechApiKey(resolveConfigSecret(schema.apiKey));
  const providerHeaders: Record<string, string> = {
    'Content-Type': contentType,
    ...(apiKey && { Authorization: `Bearer ${apiKey}` }),
  };
  const effective = filterUnshadowedHeaders(providerHeaders, schema.headers);
  return needsOpenIDAccessToken(effective);
}

/**
 * Refreshes the user's OpenID access token before a speech (TTS/STT) request
 * when the configured OpenAI-compatible speech headers require `{{LIBRECHAT_OPENID_ACCESS_TOKEN}}`.
 */
export function createSpeechOpenIDTokenRefresh({
  createOpenIDSessionTokenProvider,
  target,
}: SpeechOpenIDTokenRefreshDeps) {
  return async function refreshSpeechOpenIDToken(
    req: ServerRequest,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    if (req.method !== 'POST') {
      return next();
    }
    const user = req.user;
    const speech = req.config?.speech;
    if (user == null || speech == null || req.authStrategy !== 'openidJwt') {
      return next();
    }
    const needsToken =
      target === 'tts'
        ? speechSchemaNeedsOpenIDAccessToken(speech.tts?.openai, 'application/json')
        : speechSchemaNeedsOpenIDAccessToken(speech.stt?.openai, 'multipart/form-data');
    if (!needsToken) {
      return next();
    }
    const tokenInfo = extractOpenIDTokenInfo(user);
    if (tokenInfo == null || isOpenIDTokenValid(tokenInfo)) {
      return next();
    }

    const reauthError = await refreshSessionAccessToken({
      req,
      res,
      user,
      createOpenIDSessionTokenProvider,
      logMessage:
        '[refreshSpeechOpenIDToken] OpenID session refresh failed before the speech request',
      reauthMessage: SPEECH_REAUTH_MESSAGE,
    });
    if (reauthError) {
      if (req.file?.path) {
        await removeStagedUpload(req.file.path).catch(() => undefined);
      }
      return next(reauthError);
    }
    next();
  };
}

/**
 * Refreshes the user's OpenID access token for a file upload only when upload routing
 * selects the STT transcription path and OpenAI STT headers require `{{LIBRECHAT_OPENID_ACCESS_TOKEN}}`.
 * Throws {@link OpenIDReauthRequiredError} if refresh fails so the upload route returns 401 and cleans up.
 */
export async function refreshUploadSpeechOpenIDToken({
  req,
  res,
  endpoint,
  toolResource,
  ocrConfigured,
  ragConfigured,
  createOpenIDSessionTokenProvider,
}: UploadSpeechOpenIDRefreshParams): Promise<void> {
  if (toolResource !== EToolResources.context) {
    return;
  }
  const user = req.user;
  const speech = req.config?.speech;
  const mimeType = req.file?.mimetype;
  if (user == null || speech == null || !mimeType || req.authStrategy !== 'openidJwt') {
    return;
  }
  const mergedFileConfig = mergeFileConfig(req.config?.fileConfig);
  const extractedTextPlan = getUploadExtractedTextPlan({
    endpoint,
    toolResource,
    mimeType,
    fileConfig: mergedFileConfig,
    ocrConfigured,
    ragConfigured,
  });
  if (
    extractedTextPlan === UPLOAD_EXTRACTED_TEXT_PLANS.configuredOCR ||
    extractedTextPlan === UPLOAD_EXTRACTED_TEXT_PLANS.documentParser
  ) {
    return;
  }
  const supported = mergedFileConfig.stt?.supportedMimeTypes ?? [];
  if (!fileConfig.checkType(mimeType, supported)) {
    return;
  }
  if (!speechSchemaNeedsOpenIDAccessToken(speech.stt?.openai, 'multipart/form-data')) {
    return;
  }
  const tokenInfo = extractOpenIDTokenInfo(user);
  if (tokenInfo == null || isOpenIDTokenValid(tokenInfo)) {
    return;
  }

  const reauthError = await refreshSessionAccessToken({
    req,
    res,
    user,
    createOpenIDSessionTokenProvider,
    logMessage:
      '[refreshUploadSpeechOpenIDToken] OpenID session refresh failed before audio transcription',
    reauthMessage: SPEECH_REAUTH_MESSAGE,
  });
  if (reauthError) {
    throw reauthError;
  }
}

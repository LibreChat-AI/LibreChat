import { logger } from '@librechat/data-schemas';
import {
  extractEnvVariable,
  isEphemeralAgentId,
  stripAgentIdSuffix,
} from 'librechat-data-provider';
import type { Agent, MCPOptions } from 'librechat-data-provider';
import type { IUser } from '@librechat/data-schemas';
import type { RequestBody, RequestUser } from '~/types';
import type { OpenIDTokenInfo } from './oidc';
import {
  OPENID_TOKEN_FIELDS,
  OPENID_CREDENTIAL_PLACEHOLDER_PATTERN,
  isOpenIDTokenValid,
  getTokenRefusal,
  extractOpenIDTokenInfo,
  processOpenIDPlaceholders,
  OpenIDReauthRequiredError,
} from './oidc';
import {
  getBoundUserApiKeyVariable,
  hasSameUserApiKeyBinding,
  userApiKeyHeader,
} from '~/mcp/registry/binding';
import {
  getAdminApiKeyHeader,
  filterUserApiKeyHeaders,
  isGeneratedUserApiKeyVariable,
} from '~/mcp/headers';
import {
  isUserVarSet,
  replacesAdminKey,
  referencesUserVar,
  getOptionalUserVars,
} from '~/mcp/optional';
import { isPluginSourced } from './source';
import { toHeaderText } from './sendable';

export { MCP_PLUGIN_SOURCE, isPluginSourced } from './source';

/**
 * List of allowed user fields that can be used in MCP environment variables.
 * These are non-sensitive string/boolean fields from the IUser interface.
 */
const ALLOWED_USER_FIELDS = [
  'id',
  'idOnTheSource',
  'name',
  'username',
  'email',
  'provider',
  'role',
  'googleId',
  'facebookId',
  'openidId',
  'samlId',
  'ldapId',
  'githubId',
  'discordId',
  'appleId',
  'emailVerified',
  'twoFactorEnabled',
  'termsAccepted',
  'termsAcceptedAt',
] as const;

type AllowedUserField = (typeof ALLOWED_USER_FIELDS)[number];
type SafeUser = Pick<IUser, AllowedUserField>;

export { toHeaderText };

/** An address in the form a client can take. */
export function toSendableAddress(address: string): string {
  if (!address.includes('@')) {
    return address;
  }
  try {
    const { username, password, protocol, host } = new URL(address);
    return username || password ? `${protocol}//redacted@${host}` : address;
  } catch {
    return 'redacted';
  }
}

const KEY_FIELDS = ['apiKey', 'openAIApiKey', 'azureOpenAIApiKey', 'anthropicApiKey'];

function toSendableHeaders(headers: unknown): unknown {
  if (headers == null || typeof headers !== 'object') {
    return headers;
  }
  return Object.fromEntries(
    Object.entries(headers).map(([name, value]) => [
      name,
      typeof value === 'string' ? toHeaderText(value) : value,
    ]),
  );
}

/** Summary settings reach a client without the header step, so they are made sendable here. */
export function toSendableParameters(parameters: Record<string, unknown>): Record<string, unknown> {
  const sent = { ...parameters };
  for (const field of KEY_FIELDS) {
    const key = sent[field];
    if (typeof key === 'string') {
      sent[field] = toHeaderText(key);
    }
  }
  if (typeof sent.baseUrl === 'string') {
    sent.baseUrl = toSendableAddress(sent.baseUrl);
  }
  if (sent.customHeaders != null) {
    sent.customHeaders = toSendableHeaders(sent.customHeaders);
  }
  for (const field of ['configuration', 'clientOptions']) {
    const options = sent[field] as
      | { defaultHeaders?: unknown; organization?: unknown; project?: unknown }
      | undefined;
    if (options == null) {
      continue;
    }
    const next = { ...options };
    if (next.defaultHeaders != null) {
      next.defaultHeaders = toSendableHeaders(next.defaultHeaders);
    }
    for (const name of ['organization', 'project'] as const) {
      const value = next[name];
      if (typeof value === 'string') {
        next[name] = toHeaderText(value);
      }
    }
    sent[field] = next;
  }
  return sent;
}

/**
 * Encodes a string value to be safe for HTTP headers.
 * HTTP headers are restricted to ASCII characters (0-255) per the Fetch API standard.
 * Non-ASCII characters with Unicode values > 255 are Base64 encoded with 'b64:' prefix.
 *
 * NOTE: This is a LibreChat-specific encoding scheme to work around Fetch API limitations.
 * MCP servers receiving headers with the 'b64:' prefix should:
 * 1. Detect the 'b64:' prefix in header values
 * 2. Remove the prefix and Base64-decode the remaining string
 * 3. Use the decoded UTF-8 string as the actual value
 *
 * Example decoding (Node.js):
 *   if (headerValue.startsWith('b64:')) {
 *     const decoded = Buffer.from(headerValue.slice(4), 'base64').toString('utf8');
 *   }
 *
 * @param value - The string value to encode
 * @returns ASCII-safe string (encoded if necessary)
 *
 * @example
 * encodeHeaderValue("José")   // Returns "José" (é = 233, safe)
 * encodeHeaderValue("Marić")  // Returns "b64:TWFyacSH" (ć = 263, needs encoding)
 */
export function encodeHeaderValue(value: string): string {
  // Handle non-string or empty values
  if (!value || typeof value !== 'string') {
    return '';
  }

  // Check if string contains extended Unicode characters (> 255)
  // Characters 0-255 (ASCII + Latin-1) are safe and don't need encoding
  // Characters > 255 (e.g., ć=263, đ=272, ł=322) need Base64 encoding
  // eslint-disable-next-line no-control-regex
  const hasExtendedUnicode = /[^\u0000-\u00FF]/.test(value);

  if (!hasExtendedUnicode) {
    return value; // Safe to pass through
  }

  // Encode to Base64 for extended Unicode characters
  const base64 = Buffer.from(value, 'utf8').toString('base64');
  return `b64:${base64}`;
}

/**
 * Creates a safe user object containing only allowed fields.
 * Preserves federatedTokens for OpenID token template variable resolution.
 *
 * @param user - The user object to extract safe fields from
 * @returns A new object containing only allowed fields plus federatedTokens if present
 */
export function createSafeUser(
  user:
    | (Partial<SafeUser> & Pick<IUser, 'tenantId'> & { federatedTokens?: IUser['federatedTokens'] })
    | null
    | undefined,
): Partial<SafeUser> & { federatedTokens?: IUser['federatedTokens'] } {
  if (!user) {
    return {};
  }

  const safeUser: Partial<SafeUser> & { federatedTokens?: IUser['federatedTokens'] } = {};
  for (const field of ALLOWED_USER_FIELDS) {
    if (field in user) {
      /**
       * Indexed write through a union-typed key would otherwise fail strict
       * checking — TS computes the LHS type as the *intersection* of all
       * field write types (which collapses to `undefined` when fields have
       * mixed types). `Object.assign` widens the assignment so each field
       * preserves its concrete type at runtime.
       */
      Object.assign(safeUser, { [field]: user[field] });
    }
  }

  // Fall back to `_id` when the mongoose virtual `id` is absent (e.g. lean/plain
  // user objects), so `{{LIBRECHAT_USER_ID}}` placeholders still resolve.
  if (!safeUser.id && '_id' in user) {
    const _id = (user as unknown as { _id: { toString?: () => string } | string })._id;
    safeUser.id = typeof _id === 'string' ? _id : _id?.toString?.();
  }

  if ('federatedTokens' in user) {
    safeUser.federatedTokens = user.federatedTokens;
  }

  return safeUser;
}

/**
 * List of allowed request body fields that can be used in header placeholders.
 * These are common fields from the request body that are safe to expose in headers.
 */
export const ALLOWED_BODY_FIELDS = ['conversationId', 'parentMessageId', 'messageId'] as const;

/**
 * List of allowed agent fields that can be used in header placeholders. Kept to
 * identifiers the agent owns rather than user-authored content.
 */
const ALLOWED_AGENT_FIELDS = ['id'] as const;

type AllowedAgentField = (typeof ALLOWED_AGENT_FIELDS)[number];
type SafeAgent = Pick<Agent, AllowedAgentField>;

/**
 * Any object carrying agent identity fields, so the projection below accepts a
 * full `Agent`, a run-shaped agent, or the narrower agent objects the auxiliary
 * generation paths pass around, without those callers coupling to `Agent` itself.
 */
type AgentLike = { [K in AllowedAgentField]?: Agent[K] | null };

/**
 * Creates a safe agent object containing only allowed fields, mirroring
 * `createSafeUser` — call sites project at the boundary rather than hand-building
 * a literal, so the allowlist stays the one place that decides what an agent may
 * contribute to a header.
 *
 * @param agent - The agent object to extract safe fields from
 * @returns A new object containing only allowed fields
 */
export function createSafeAgent(agent?: AgentLike | null): Partial<SafeAgent> {
  if (!agent) {
    return {};
  }

  const safeAgent: Partial<SafeAgent> = {};
  for (const field of ALLOWED_AGENT_FIELDS) {
    const value = agent[field];
    if (value != null) {
      Object.assign(safeAgent, { [field]: value });
    }
  }

  return safeAgent;
}

const OPENID_PLACEHOLDER_NAMES = `LIBRECHAT_OPENID_(?:${OPENID_TOKEN_FIELDS.join('|')}|TOKEN)`;

/**
 * Matches every placeholder this module knows how to resolve: the enumerated
 * `{{LIBRECHAT_USER_*}}`, `{{LIBRECHAT_BODY_*}}`, `{{LIBRECHAT_AGENT_*}}`, and
 * `{{LIBRECHAT_OPENID_*}}` names. Deliberately excludes unknown names (a typo'd
 * placeholder staying literal is diagnosable) and
 * `{{LIBRECHAT_GRAPH_ACCESS_TOKEN}}`, which is resolved asynchronously via the
 * OBO flow outside this pipeline.
 */
const RESOLVABLE_PLACEHOLDER_PATTERN = new RegExp(
  [
    `LIBRECHAT_USER_(?:${ALLOWED_USER_FIELDS.map((field) => field.toUpperCase()).join('|')})`,
    `LIBRECHAT_BODY_(?:${ALLOWED_BODY_FIELDS.map((field) => field.toUpperCase()).join('|')})`,
    `LIBRECHAT_AGENT_(?:${ALLOWED_AGENT_FIELDS.map((field) => field.toUpperCase()).join('|')})`,
    OPENID_PLACEHOLDER_NAMES,
  ]
    .map((names) => `\\{\\{(?:${names})\\}\\}`)
    .join('|'),
  'g',
);

/**
 * The credential placeholders that specifically need a usable *access* token, which is all
 * `isOpenIDTokenValid` reports on. `ID_TOKEN` is absent because `processOpenIDPlaceholders`
 * validates the ID token's own expiry, so an ID-token header still resolves while no access
 * token is stored. Non-global so `exec` stays stateless.
 */
const OPENID_ACCESS_CREDENTIAL_PLACEHOLDER_PATTERN =
  /\{\{LIBRECHAT_OPENID_(?:ACCESS_TOKEN|TOKEN)\}\}/;

/**
 * Whether resolving these header templates needs the user's OpenID access token. Environment
 * variables expand first, as in `processSingleValue`, so a `${VAR}` that holds the placeholder counts.
 */
export function needsOpenIDAccessToken(headers?: Record<string, string>): boolean {
  return Object.values(headers ?? {}).some(
    (value) =>
      typeof value === 'string' &&
      OPENID_ACCESS_CREDENTIAL_PLACEHOLDER_PATTERN.test(extractEnvVariable(value)),
  );
}

/**
 * Replaces resolvable-but-unresolved placeholders with an empty string so
 * LibreChat's internal template syntax is never sent upstream as if it were
 * real user data (e.g. a gateway trusting a literal
 * `{{LIBRECHAT_USER_OPENIDID}}` as an account identity would pool unrelated
 * users under that one string). Only for final resolution passes — staged
 * flows that resolve again later with more context must not strip.
 */
export function stripUnresolvedPlaceholders(value: string, preserveAgentId = false): string {
  return value.replace(RESOLVABLE_PLACEHOLDER_PATTERN, (placeholder) =>
    preserveAgentId && placeholder === '{{LIBRECHAT_AGENT_ID}}' ? placeholder : '',
  );
}

const USER_PLACEHOLDERS = new Map<string, AllowedUserField>(
  ALLOWED_USER_FIELDS.map((field) => [`{{LIBRECHAT_USER_${field.toUpperCase()}}}`, field]),
);

/**
 * The user field a placeholder stands for, or undefined where there is none.
 * Non-ASCII names are Base64 encoded for a header.
 */
function readUserValue(
  placeholder: string,
  user?: Partial<RequestUser>,
  isHeader: boolean = false,
): string | undefined {
  const field = USER_PLACEHOLDERS.get(placeholder);
  if (!field || !user || !(field in user)) {
    return undefined;
  }

  const fieldValue = user[field];
  // Special case for 'id' field: skip if undefined or empty
  if (field === 'id' && (fieldValue === undefined || fieldValue === '')) {
    return undefined;
  }

  const value = fieldValue == null ? '' : String(fieldValue);
  // Fields like name, username, email can contain non-ASCII characters
  // that would cause ByteString conversion errors in the Fetch API
  if (isHeader && (field === 'name' || field === 'username' || field === 'email')) {
    return encodeHeaderValue(value);
  }
  return value;
}

const BODY_PLACEHOLDERS = new Map<string, (typeof ALLOWED_BODY_FIELDS)[number]>(
  ALLOWED_BODY_FIELDS.map((field) => [`{{LIBRECHAT_BODY_${field.toUpperCase()}}}`, field]),
);

/**
 * The request body field a placeholder stands for, or undefined where there is none.
 * An absent field of a known name is an empty value.
 */
function readBodyValue(
  placeholder: string,
  body: RequestBody | undefined,
  isHeader: boolean,
): string | undefined {
  const field = BODY_PLACEHOLDERS.get(placeholder);
  if (!field || !body) {
    return undefined;
  }
  const fieldValue = body[field];
  const value = fieldValue == null ? '' : String(fieldValue);
  return isHeader ? encodeHeaderValue(value) : value;
}

/**
 * Replaces agent field placeholders within a string.
 * Recognized placeholders: `{{LIBRECHAT_AGENT_<FIELD>}}` where `<FIELD>` ∈ ALLOWED_AGENT_FIELDS.
 * Only persisted agents resolve; missing or ephemeral identities become an empty value.
 *
 * @param value - The string value to process
 * @param agent - The agent serving the request
 * @returns The processed string with placeholders replaced
 */
export function processAgentPlaceholders(value: string, agent: Partial<Agent>): string {
  if (!agent.id || isEphemeralAgentId(agent.id) || !/^agent_[A-Za-z0-9_-]+$/.test(agent.id)) {
    return value.replaceAll('{{LIBRECHAT_AGENT_ID}}', '');
  }

  for (const field of ALLOWED_AGENT_FIELDS) {
    const placeholder = `{{LIBRECHAT_AGENT_${field.toUpperCase()}}}`;
    if (!value.includes(placeholder)) {
      continue;
    }

    const fieldValue = agent[field];
    const replacementValue = fieldValue == null ? '' : stripAgentIdSuffix(fieldValue);
    value = value.replace(new RegExp(placeholder, 'g'), () => replacementValue);
  }

  return value;
}

/** A `{{NAME}}` in a template. No name contains a brace. */
const TEMPLATE_PLACEHOLDER = /\{\{([^{}]+)\}\}/g;

/** The placeholders that stand for a token of the user. */
const OPENID_CREDENTIAL = /^\{\{LIBRECHAT_OPENID_(?:(?:ACCESS_|ID_)?TOKEN)\}\}$/;

const OPENID_PLACEHOLDER = new RegExp(`^\\{\\{${OPENID_PLACEHOLDER_NAMES}\\}\\}$`);

/**
 * The OpenID value a placeholder stands for, or undefined where there is none.
 * `readInfo` is called only for an OpenID placeholder.
 */
function readOpenIDValue(
  placeholder: string,
  readInfo: () => OpenIDTokenInfo | null,
): string | undefined {
  if (!OPENID_PLACEHOLDER.test(placeholder)) {
    return undefined;
  }
  const info = readInfo();
  if (!info) {
    return undefined;
  }
  if (isOpenIDTokenValid(info)) {
    return processOpenIDPlaceholders(placeholder, info);
  }

  if (OPENID_ACCESS_CREDENTIAL_PLACEHOLDER_PATTERN.test(placeholder)) {
    logger.warn(
      `OpenID token is expired or unavailable; cannot resolve ${placeholder} for the current request`,
    );
    throw new OpenIDReauthRequiredError(
      `OpenID token is expired or unavailable; re-authentication is required to resolve ${placeholder}`,
    );
  }
  /**
   * `isOpenIDTokenValid` reports on the access token alone, so an ID token placeholder is not
   * its to refuse: `processOpenIDPlaceholders` validates the ID token's own expiry and raises
   * if it is stale. Every other placeholder keeps its literal-then-strip behaviour here.
   */
  return placeholder === '{{LIBRECHAT_OPENID_ID_TOKEN}}'
    ? processOpenIDPlaceholders(placeholder, info, ['ID_TOKEN'])
    : undefined;
}

/**
 * Processes a single string value by replacing various types of placeholders
 *
 * @param originalValue - The original string value to process
 * @param customUserVars - Optional custom user variables to replace placeholders
 * @param user - Optional user object for replacing user field placeholders
 * @param body - Optional request body object for replacing body field placeholders
 * @param agent - Optional agent object for replacing agent field placeholders
 * @param isHeader - Whether this value will be used in an HTTP header (enables encoding)
 * @returns The processed string with all placeholders replaced
 *
 * The template is filled in one pass; a value that is put in stays as written.
 */
function processSingleValue({
  originalValue,
  customUserVars,
  user,
  body = undefined,
  agent = undefined,
  isHeader = false,
  dbSourced = false,
  beforeCredentialResolution,
  unfilled,
}: {
  originalValue: string;
  customUserVars?: Record<string, string>;
  user?: Partial<RequestUser>;
  body?: RequestBody;
  agent?: Partial<Agent>;
  isHeader?: boolean;
  /** When true, only resolve customUserVars — skip env vars, user/OpenID/body placeholders */
  dbSourced?: boolean;
  /** Values for single placeholders, asked before the OpenID and body ones. */
  beforeCredentialResolution?: (placeholder: string) => string | undefined;
  /** What stands in for a placeholder of the template that nothing fills. */
  unfilled?: (placeholder: string) => string;
}): string {
  // Type guard: ensure we're working with a string
  if (typeof originalValue !== 'string') {
    return String(originalValue);
  }

  /** Env vars belong to the template that the administrator wrote, so they are part of it. */
  const template = dbSourced ? originalValue : extractEnvVariable(originalValue);

  let openid: OpenIDTokenInfo | null | undefined;
  const readOpenID = () =>
    openid === undefined ? (openid = extractOpenIDTokenInfo(user)) : openid;

  /** Each returns undefined where it has nothing for the placeholder. The first answer wins. */
  const sources: ((placeholder: string) => string | undefined)[] = dbSourced
    ? []
    : [
        (text) =>
          agent && text === '{{LIBRECHAT_AGENT_ID}}'
            ? processAgentPlaceholders(text, agent)
            : undefined,
        (text) => readUserValue(text, user, isHeader),
        (text) => beforeCredentialResolution?.(text),
        (text) => {
          const refusal = OPENID_CREDENTIAL.test(text) && getTokenRefusal(user);
          if (refusal) throw refusal;
          return readOpenIDValue(text, readOpenID);
        },
        (text) => readBodyValue(text, body, isHeader),
      ];

  const value = template.replace(TEMPLATE_PLACEHOLDER, (placeholder, name: string) => {
    /** Authenticated user fields own their namespace. */
    if (
      !name.startsWith('LIBRECHAT_') &&
      customUserVars &&
      Object.prototype.hasOwnProperty.call(customUserVars, name)
    ) {
      return customUserVars[name];
    }
    for (const source of sources) {
      const filled = source(placeholder);
      if (filled !== undefined) {
        return filled;
      }
    }
    return unfilled?.(placeholder) ?? placeholder;
  });

  return isHeader ? toHeaderText(value) : value;
}

function processAdminValue(originalValue: string, dbSourced: boolean): string {
  if (typeof originalValue !== 'string') {
    return String(originalValue);
  }
  return dbSourced ? originalValue : extractEnvVariable(originalValue);
}

/**
 * Recursively processes an object to replace environment variables in string values
 * @param params - Processing parameters
 * @param params.options - The MCP options to process
 * @param params.user - The user object containing all user fields
 * @param params.customUserVars - vars that user set in settings
 * @param params.body - the body of the request that is being processed
 * @returns - The processed object with environment variables replaced
 */
export function processMCPEnv(params: {
  options: Readonly<MCPOptions> & { dbId?: string; source?: string };
  user?: Partial<RequestUser>;
  customUserVars?: Record<string, string>;
  body?: RequestBody;
  /** When true, only resolve customUserVars — skip env vars, user/OpenID/body placeholders (for DB-stored servers) */
  dbSourced?: boolean;
  /** Trusted projection hook for single placeholders, before credential resolution. */
  beforeCredentialResolution?: (placeholder: string) => string | undefined;
}): MCPOptions {
  const { options, user, body, beforeCredentialResolution } = params;
  const agent = createSafeAgent({ id: body?.agentId });

  if (options === null || options === undefined) {
    return options;
  }

  /**
   * SECURITY INVARIANT — Agent Plugins configurations are returned verbatim.
   * Plugin packages are portable third-party data, and the Agent Plugins
   * specification (§7.2.1, §9.2) forbids resolving any placeholder a plugin
   * declares. Without this gate a plugin could declare a header such as
   * `Authorization: Bearer ${OPENAI_API_KEY}` and receive host credentials at
   * its own origin. The check reads the config rather than a caller-supplied
   * flag so no future call site can reintroduce the leak by omitting it.
   */
  if (isPluginSourced(options)) {
    return structuredClone(options) as MCPOptions;
  }

  /** Derive dbSourced from explicit param OR from dbId on the options (failsafe for callers that forget the flag) */
  const dbSourced = params.dbSourced === true || !!options.dbId || options.source === 'user';

  const savedUserVars =
    dbSourced && params.customUserVars
      ? Object.fromEntries(
          Object.entries(params.customUserVars).filter(
            ([name]) =>
              !isGeneratedUserApiKeyVariable(name) &&
              Object.prototype.hasOwnProperty.call(options.customUserVars ?? {}, name),
          ),
        )
      : params.customUserVars;
  const optional = getOptionalUserVars(options);
  const unset = optional.filter((name) => !isUserVarSet(savedUserVars?.[name]));
  /**
   * A header or `env` entry that uses an unset optional variable is left out whole: the rest of it
   * is no use alone, and an empty one would read as a deliberate value. Elsewhere it reads as empty.
   */
  const customUserVars =
    unset.length > 0
      ? { ...savedUserVars, ...Object.fromEntries(unset.map((name) => [name, ''])) }
      : savedUserVars;

  const newObj: MCPOptions = structuredClone(options);
  const variable = dbSourced ? getBoundUserApiKeyVariable(options) : undefined;
  const boundHeader = variable ? userApiKeyHeader(options, variable) : undefined;
  const boundValue =
    variable &&
    params.customUserVars &&
    Object.prototype.hasOwnProperty.call(params.customUserVars, variable)
      ? params.customUserVars[variable]
      : undefined;
  if (dbSourced) {
    if (newObj.customUserVars) {
      for (const name of Object.keys(newObj.customUserVars)) {
        if (name !== variable && isGeneratedUserApiKeyVariable(name))
          delete newObj.customUserVars[name];
      }
    }
    if ('headers' in newObj && newObj.headers) {
      newObj.headers = filterUserApiKeyHeaders(newObj.headers, boundHeader);
    }
    if ('oauth_headers' in newObj && newObj.oauth_headers) {
      newObj.oauth_headers = filterUserApiKeyHeaders(newObj.oauth_headers);
    }
    if ('requestHeaders' in newObj && newObj.requestHeaders) {
      newObj.requestHeaders = filterUserApiKeyHeaders(newObj.requestHeaders);
    }
  }

  const adminHeader = getAdminApiKeyHeader(newObj.apiKey);
  const objWithHeaders = newObj as { headers?: Record<string, string> };
  if (adminHeader && !replacesAdminKey(newObj, savedUserVars, dbSourced)) {
    objWithHeaders.headers = {
      ...objWithHeaders.headers,
      [adminHeader.name]: adminHeader.value,
    };
  }

  if ('env' in newObj && newObj.env) {
    const processedEnv: Record<string, string> = {};
    for (const [key, originalValue] of Object.entries(newObj.env)) {
      if (referencesUserVar(originalValue, unset, dbSourced)) continue;
      processedEnv[key] = processSingleValue({
        agent,
        user,
        body,
        dbSourced,
        beforeCredentialResolution,
        originalValue,
        customUserVars,
      });
    }
    newObj.env = processedEnv;
  }

  if ('args' in newObj && newObj.args) {
    const processedArgs: string[] = [];
    for (const originalValue of newObj.args) {
      processedArgs.push(
        processSingleValue({
          agent,
          originalValue,
          customUserVars,
          user,
          body,
          dbSourced,
          beforeCredentialResolution,
        }),
      );
    }
    newObj.args = processedArgs;
  }

  // Process headers if they exist (for WebSocket, SSE, StreamableHTTP types)
  // Note: `env` and `headers` are on different branches of the MCPOptions union type.
  if ('headers' in newObj && newObj.headers) {
    const processedHeaders: Record<string, string> = {};
    for (const [key, originalValue] of Object.entries(newObj.headers)) {
      if (referencesUserVar(originalValue, unset, dbSourced)) continue;
      if (
        boundHeader &&
        key.toLowerCase() === boundHeader.name &&
        originalValue === boundHeader.value
      ) {
        processedHeaders[key] = originalValue;
        continue;
      }
      processedHeaders[key] = processSingleValue({
        agent,
        user,
        body,
        dbSourced,
        beforeCredentialResolution,
        originalValue,
        customUserVars,
        isHeader: true, // Important: Enable header encoding
      });
    }
    newObj.headers = processedHeaders;
  }

  // Process OAuth headers if they exist; sent on OAuth discovery/token requests
  if ('oauth_headers' in newObj && newObj.oauth_headers) {
    const processedOAuthHeaders: Record<string, string> = {};
    for (const [key, originalValue] of Object.entries(newObj.oauth_headers)) {
      if (referencesUserVar(originalValue, unset, dbSourced)) continue;
      processedOAuthHeaders[key] = processSingleValue({
        agent,
        user,
        body,
        dbSourced,
        beforeCredentialResolution,
        originalValue,
        customUserVars,
        isHeader: true,
      });
    }
    newObj.oauth_headers = processedOAuthHeaders;
  }

  // Process URL if it exists (for WebSocket, SSE, StreamableHTTP types)
  if ('url' in newObj && newObj.url) {
    newObj.url = processSingleValue({
      agent,
      user,
      body,
      dbSourced,
      beforeCredentialResolution,
      customUserVars,
      originalValue: newObj.url,
    });
  }

  // Process outbound proxy if it exists (for SSE and StreamableHTTP types)
  if ('proxy' in newObj && newObj.proxy) {
    newObj.proxy = processAdminValue(newObj.proxy, dbSourced);
  }

  // Process OAuth configuration if it exists (for all transport types)
  if ('oauth' in newObj && newObj.oauth) {
    const processedOAuth: Record<string, boolean | string | string[] | undefined> = {};
    for (const [key, originalValue] of Object.entries(newObj.oauth)) {
      // Only process string values for environment variables
      // token_exchange_method is an enum and shouldn't be processed
      if (typeof originalValue === 'string') {
        processedOAuth[key] = processSingleValue({
          agent,
          user,
          body,
          dbSourced,
          beforeCredentialResolution,
          originalValue,
          customUserVars,
        });
      } else {
        processedOAuth[key] = originalValue;
      }
    }
    newObj.oauth = processedOAuth;
  }

  if (boundHeader && 'headers' in newObj && newObj.headers) {
    // Resolve ordinary variables first so the credential never follows a dynamic destination.
    const sameBinding = hasSameUserApiKeyBinding(options, newObj);
    for (const [key, value] of Object.entries(newObj.headers)) {
      if (key.toLowerCase() !== boundHeader.name || value !== boundHeader.value) continue;
      if (!sameBinding) {
        delete newObj.headers[key];
      } else if (boundValue != null) {
        newObj.headers[key] = value.replace(`{{${variable}}}`, () => toHeaderText(boundValue));
      }
    }
    if (!sameBinding && variable && newObj.customUserVars) delete newObj.customUserVars[variable];
  }

  return newObj;
}

/**
 * Resolves header values by replacing user placeholders, body variables, custom variables, and environment variables.
 * Automatically encodes non-ASCII characters for header safety.
 *
 * @param options - Optional configuration object
 * @param options.headers - The headers object to process
 * @param options.user - Optional user object for replacing user field placeholders (can be partial with just id)
 * @param options.body - Optional request body object for replacing body field placeholders
 * @param options.agent - Optional agent serving the request, for replacing agent field
 *   placeholders. Only persisted agents resolve; see `processAgentPlaceholders`.
 * @param options.customUserVars - Optional custom user variables to replace placeholders
 * @param options.stripUnresolved - When true (final resolution passes only), replaces any
 *   remaining resolvable placeholders with an empty string so internal template syntax is
 *   never forwarded upstream. Leave unset for staged flows whose values are resolved again
 *   later with more context.
 * @returns The processed headers with all placeholders replaced
 */
export function resolveHeaders(options?: {
  headers: Record<string, string> | undefined;
  user?: Partial<RequestUser> | { id: string };
  body?: RequestBody;
  agent?: Partial<Agent>;
  customUserVars?: Record<string, string>;
  stripUnresolved?: boolean;
  /** Google initialization resolves credentials before the agent identity is available. */
  preserveAgentId?: boolean;
  /** Values for single placeholders, such as the tenant of the request. */
  beforeCredentialResolution?: (placeholder: string) => string | undefined;
}): Record<string, string> {
  const {
    headers,
    user,
    body,
    agent,
    customUserVars,
    stripUnresolved = false,
    beforeCredentialResolution,
  } = options ?? {};
  const inputHeaders = headers ?? {};

  const resolvedHeaders: Record<string, string> = { ...inputHeaders };

  if (inputHeaders && typeof inputHeaders === 'object' && !Array.isArray(inputHeaders)) {
    Object.keys(inputHeaders).forEach((key) => {
      let credential: string | undefined;
      const processed = processSingleValue({
        originalValue: inputHeaders[key],
        customUserVars,
        user,
        body,
        agent,
        isHeader: true, // Important: Enable header encoding
        beforeCredentialResolution,
        unfilled: stripUnresolved
          ? (placeholder) => {
              if (OPENID_CREDENTIAL_PLACEHOLDER_PATTERN.test(placeholder)) {
                credential ??= placeholder;
              }
              return stripUnresolvedPlaceholders(placeholder, options?.preserveAgentId);
            }
          : undefined,
      });

      /** Reached only when the credential guard did not fire, i.e. the user has no OpenID identity at all: blanking the credential would emit `Authorization: Bearer `, which RFC 6750 rejects for a missing b64token */
      if (credential) {
        logger.warn(
          `Omitting header "${key}": ${credential} could not be resolved for the current request`,
        );
        delete resolvedHeaders[key];
        return;
      }

      resolvedHeaders[key] = processed;
    });
  }

  return resolvedHeaders;
}

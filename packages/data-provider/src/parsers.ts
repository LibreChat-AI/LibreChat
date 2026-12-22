import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc.js';
import timezonePlugin from 'dayjs/plugin/timezone.js';
import type { ZodIssue } from 'zod';
import type * as a from './types/content';
import type * as s from './schemas';
import type * as t from './types';
import {
  openAISchema,
  openRouterSchema,
  googleSchema,
  EModelEndpoint,
  isAgentsEndpoint,
  isRetiredEndpoint,
  Providers,
  anthropicSchema,
  compactAgentsSchema,
  compactGoogleSchema,
  resolveLocalizedString,
} from './schemas';
import { bedrockInputSchema } from './bedrock';
import { ContentTypes } from './types/runs';
import { alternateName } from './config';

dayjs.extend(utc);
dayjs.extend(timezonePlugin);

type EndpointSchema =
  | typeof openAISchema
  | typeof openRouterSchema
  | typeof googleSchema
  | typeof anthropicSchema
  | typeof compactAgentsSchema
  | typeof bedrockInputSchema;

export type EndpointSchemaKey = EModelEndpoint;
type EndpointSchemaLookupKey = EModelEndpoint | Providers.OPENROUTER;

const endpointSchemas: Record<EndpointSchemaLookupKey, EndpointSchema> = {
  [EModelEndpoint.openAI]: openAISchema,
  [EModelEndpoint.azureOpenAI]: openAISchema,
  [EModelEndpoint.custom]: openAISchema,
  [Providers.OPENROUTER]: openRouterSchema,
  [EModelEndpoint.google]: googleSchema,
  [EModelEndpoint.anthropic]: anthropicSchema,
  [EModelEndpoint.agents]: compactAgentsSchema,
  [EModelEndpoint.bedrock]: bedrockInputSchema,
};

const isEndpointSchemaLookupKey = (value?: string | null): value is EndpointSchemaLookupKey =>
  value != null && Object.prototype.hasOwnProperty.call(endpointSchemas, value);

const getFallbackEndpointSchema = <TSchema>(
  schemas: Record<EndpointSchemaLookupKey, TSchema>,
  endpointType?: EndpointSchemaKey | null,
  defaultParamsEndpoint?: string | null,
): TSchema | undefined => {
  if (!endpointType) {
    return undefined;
  }

  const overrideSchema = isEndpointSchemaLookupKey(defaultParamsEndpoint)
    ? schemas[defaultParamsEndpoint]
    : undefined;
  return overrideSchema ?? schemas[endpointType];
};

/** Get the enabled endpoints from the `ENDPOINTS` environment variable */
export function getEnabledEndpoints() {
  const defaultEndpoints: string[] = [
    EModelEndpoint.openAI,
    EModelEndpoint.agents,
    EModelEndpoint.azureOpenAI,
    EModelEndpoint.google,
    EModelEndpoint.anthropic,
    EModelEndpoint.bedrock,
  ];

  const endpointsEnv = process.env.ENDPOINTS ?? '';
  let enabledEndpoints = defaultEndpoints;
  if (endpointsEnv) {
    enabledEndpoints = endpointsEnv
      .split(',')
      .map((endpoint) => endpoint.trim())
      .filter((endpoint) => endpoint !== '' && !isRetiredEndpoint(endpoint));
  }
  return enabledEndpoints;
}

/** Orders an existing EndpointsConfig object based on enabled endpoint/custom ordering */
export function orderEndpointsConfig(endpointsConfig: t.TEndpointsConfig) {
  if (!endpointsConfig) {
    return {};
  }
  const enabledEndpoints = getEnabledEndpoints();
  const endpointKeys = Object.keys(endpointsConfig);
  const defaultCustomIndex = enabledEndpoints.indexOf(EModelEndpoint.custom);
  return endpointKeys.reduce(
    (accumulatedConfig: Record<string, t.TConfig | null | undefined>, currentEndpointKey) => {
      if (isRetiredEndpoint(currentEndpointKey)) {
        return accumulatedConfig;
      }
      const isCustom = !(currentEndpointKey in EModelEndpoint);
      const isEnabled = enabledEndpoints.includes(currentEndpointKey);
      if (!isEnabled && !isCustom) {
        return accumulatedConfig;
      }

      const index = enabledEndpoints.indexOf(currentEndpointKey);

      if (isCustom) {
        accumulatedConfig[currentEndpointKey] = {
          order: defaultCustomIndex >= 0 ? defaultCustomIndex : 9999,
          ...(endpointsConfig[currentEndpointKey] as Omit<t.TConfig, 'order'> & { order?: number }),
        };
      } else if (endpointsConfig[currentEndpointKey]) {
        accumulatedConfig[currentEndpointKey] = {
          ...endpointsConfig[currentEndpointKey],
          order: index,
        };
      }
      return accumulatedConfig;
    },
    {},
  );
}

/** Converts an array of Zod issues into a string. */
export function errorsToString(errors: ZodIssue[]) {
  return errors
    .map((error) => {
      const field = error.path.join('.');
      const message = error.message;

      return `${field}: ${message}`;
    })
    .join(' ');
}

export function getFirstDefinedValue(possibleValues: string[]) {
  let returnValue;
  for (const value of possibleValues) {
    if (value) {
      returnValue = value;
      break;
    }
  }
  return returnValue;
}

export function getNonEmptyValue(possibleValues: string[]) {
  for (const value of possibleValues) {
    if (value && value.trim() !== '') {
      return value;
    }
  }
  return undefined;
}

export type TPossibleValues = {
  models: string[];
};

export const parseConvo = ({
  endpoint,
  endpointType,
  conversation,
  possibleValues,
  defaultParamsEndpoint,
}: {
  endpoint: EndpointSchemaKey;
  endpointType?: EndpointSchemaKey | null;
  conversation: Partial<s.TConversation | s.TPreset> | null;
  possibleValues?: TPossibleValues;
  defaultParamsEndpoint?: string | null;
}) => {
  const primarySchema = endpointSchemas[endpoint] as EndpointSchema | undefined;

  if (!primarySchema && !endpointType) {
    throw new Error(`Unknown endpoint: ${endpoint}`);
  }

  const schema =
    primarySchema ??
    getFallbackEndpointSchema(endpointSchemas, endpointType, defaultParamsEndpoint);
  const convo = schema?.parse(conversation) as s.TConversation | undefined;
  const { models } = possibleValues ?? {};

  if (models && convo) {
    convo.model = getFirstDefinedValue(models) ?? convo.model;
  }

  return convo;
};

/** Match GPT followed by digit, optional decimal, and optional suffix
 *
 * Examples: gpt-4, gpt-4o, gpt-4.5, gpt-5a, etc. */
const extractGPTVersion = (modelStr: string): string => {
  const gptMatch = modelStr.match(/gpt-(\d+(?:\.\d+)?)([a-z])?/i);
  if (gptMatch) {
    const version = gptMatch[1];
    const suffix = gptMatch[2] || '';
    return `GPT-${version}${suffix}`;
  }
  return '';
};

/** Match omni models (o1, o3, etc.), "o" followed by a digit, possibly with decimal */
const extractOmniVersion = (modelStr: string): string => {
  const omniMatch = modelStr.match(/\bo(\d+(?:\.\d+)?)\b/i);
  if (omniMatch) {
    const version = omniMatch[1];
    return `o${version}`;
  }
  return '';
};

export const getResponseSender = (endpointOption: Partial<t.TEndpointOption>): string => {
  const {
    model: _m,
    endpoint: _e,
    endpointType,
    modelDisplayLabel: _mdl,
    chatGptLabel: _cgl,
    modelLabel: _ml,
  } = endpointOption;

  const endpoint = _e as EModelEndpoint;

  const model = _m ?? '';
  const modelDisplayLabel = _mdl ?? '';
  const chatGptLabel = _cgl ?? '';
  const modelLabel = _ml ?? '';
  if (
    [EModelEndpoint.openAI, EModelEndpoint.bedrock, EModelEndpoint.azureOpenAI].includes(endpoint)
  ) {
    if (modelLabel) {
      return modelLabel;
    } else if (chatGptLabel) {
      // @deprecated - prefer modelLabel
      return chatGptLabel;
    } else if (model && extractOmniVersion(model)) {
      return extractOmniVersion(model);
    } else if (model && (model.includes('mistral') || model.includes('codestral'))) {
      return 'Mistral';
    } else if (model && model.includes('deepseek')) {
      return 'Deepseek';
    } else if (model && model.includes('kimi')) {
      return 'Kimi';
    } else if (model && model.includes('moonshot')) {
      return 'Moonshot';
    } else if (model && model.toLowerCase().includes('minimax')) {
      return 'MiniMax';
    } else if (model && model.includes('gpt-')) {
      const gptVersion = extractGPTVersion(model);
      return gptVersion || 'GPT';
    }
    return (alternateName[endpoint] as string | undefined) ?? 'AI';
  }

  if (endpoint === EModelEndpoint.anthropic) {
    return modelLabel || 'Claude';
  }

  if (endpoint === EModelEndpoint.bedrock) {
    return modelLabel || alternateName[endpoint];
  }

  if (endpoint === EModelEndpoint.google) {
    if (modelLabel) {
      return modelLabel;
    } else if (model?.toLowerCase().includes('gemma') === true) {
      return 'Gemma';
    }

    return 'Gemini';
  }

  if (endpoint === EModelEndpoint.custom || endpointType === EModelEndpoint.custom) {
    if (modelLabel) {
      return modelLabel;
    } else if (chatGptLabel) {
      // @deprecated - prefer modelLabel
      return chatGptLabel;
    } else if (model && extractOmniVersion(model)) {
      return extractOmniVersion(model);
    } else if (model && (model.includes('mistral') || model.includes('codestral'))) {
      return 'Mistral';
    } else if (model && model.includes('deepseek')) {
      return 'Deepseek';
    } else if (model && model.includes('kimi')) {
      return 'Kimi';
    } else if (model && model.includes('moonshot')) {
      return 'Moonshot';
    } else if (model && model.toLowerCase().includes('minimax')) {
      return 'MiniMax';
    } else if (model && model.includes('gpt-')) {
      const gptVersion = extractGPTVersion(model);
      return gptVersion || 'GPT';
    } else if (modelDisplayLabel) {
      return modelDisplayLabel;
    }

    return 'AI';
  }

  return '';
};

type CompactEndpointSchema =
  | typeof openAISchema
  | typeof compactAgentsSchema
  | typeof compactGoogleSchema
  | typeof openRouterSchema
  | typeof anthropicSchema
  | typeof bedrockInputSchema;

const compactEndpointSchemas: Record<EndpointSchemaLookupKey, CompactEndpointSchema> = {
  [EModelEndpoint.openAI]: openAISchema,
  [EModelEndpoint.azureOpenAI]: openAISchema,
  [EModelEndpoint.custom]: openAISchema,
  [Providers.OPENROUTER]: openRouterSchema,
  [EModelEndpoint.agents]: compactAgentsSchema,
  [EModelEndpoint.google]: compactGoogleSchema,
  [EModelEndpoint.bedrock]: bedrockInputSchema,
  [EModelEndpoint.anthropic]: anthropicSchema,
};

export const parseCompactConvo = ({
  endpoint,
  endpointType,
  conversation,
  possibleValues,
  defaultParamsEndpoint,
}: {
  endpoint?: EndpointSchemaKey;
  endpointType?: EndpointSchemaKey | null;
  conversation: Partial<s.TConversation | s.TPreset>;
  possibleValues?: TPossibleValues;
  defaultParamsEndpoint?: string | null;
}): Omit<s.TConversation, 'iconURL'> | null => {
  if (!endpoint) {
    throw new Error(`undefined endpoint: ${endpoint}`);
  }

  const primarySchema = compactEndpointSchemas[endpoint] as CompactEndpointSchema | undefined;

  if (!primarySchema && !endpointType) {
    throw new Error(`Unknown endpoint: ${endpoint}`);
  }

  const schema =
    primarySchema ??
    getFallbackEndpointSchema(compactEndpointSchemas, endpointType, defaultParamsEndpoint);

  if (!schema) {
    throw new Error(`Unknown endpointType: ${endpointType}`);
  }

  // Strip iconURL from input before parsing - it should only be derived server-side
  // from model spec configuration, not accepted from client requests
  const { iconURL: _clientIconURL, ...conversationWithoutIconURL } = conversation;

  const convo = schema.parse(conversationWithoutIconURL) as s.TConversation | null;
  const { models } = possibleValues ?? {};

  if (models && convo) {
    convo.model = getFirstDefinedValue(models) ?? convo.model;
  }

  return convo;
};

export function parseTextParts(
  contentParts: Array<a.StoredContentPart | undefined>,
  skipReasoning: boolean = false,
  options?: { includeSteer?: boolean },
): string {
  let result = '';
  const append = (textValue: string) => {
    if (
      result.length > 0 &&
      textValue.length > 0 &&
      result[result.length - 1] !== ' ' &&
      textValue[0] !== ' '
    ) {
      result += ' ';
    }
    result += textValue;
  };

  for (const part of contentParts) {
    if (!part?.type) {
      continue;
    }
    if (part.type === ContentTypes.TEXT) {
      append((typeof part.text === 'string' ? part.text : part.text?.value) || '');
    } else if (part.type === ContentTypes.STEER && options?.includeSteer === true) {
      /** Mid-run user speech: excluded by default so generic extraction (TTS
       *  reading assistant output) never speaks the user's own words — the
       *  full-record surfaces (search indexing, persisted abort text) opt in. */
      append(typeof part.steer === 'string' ? part.steer : '');
    } else if (part.type === ContentTypes.THINK && !skipReasoning) {
      append(typeof part.think === 'string' ? part.think : '');
    }
  }

  return result;
}

const thinkingBlockPattern = /:::thinking([\s\S]*?):::/;

/**
 * Splits legacy plain-text reasoning from the answer exactly as the message view renders it:
 * the first `:::thinking ... :::` block becomes the collapsible Thoughts, the rest is the answer.
 */
export function parseThinkingContent(text: string): {
  thinkingContent: string;
  regularContent: string;
} {
  const thinkingMatch = text.match(thinkingBlockPattern);
  return {
    thinkingContent: thinkingMatch ? thinkingMatch[1].trim() : '',
    regularContent: thinkingMatch ? text.replace(thinkingBlockPattern, '').trim() : text,
  };
}

/**
 * The text Read Aloud speaks for a message: the answer the message view shows, never its
 * reasoning. Covers both reasoning shapes the UI collapses into Thoughts: `think` content parts
 * and the legacy `:::thinking ... :::` block in plain text.
 */
export function getSpeechText(message: {
  content?: Array<a.StoredContentPart | undefined> | string | null;
  text?: string | null;
}): string {
  if (Array.isArray(message.content) && message.content.length > 0) {
    return parseTextParts(message.content, true).trim();
  }
  const text =
    typeof message.content === 'string' && message.content ? message.content : message.text;
  return parseThinkingContent(text ?? '').regularContent.trim();
}

export const SEPARATORS = ['.', '?', '!', '۔', '。', '‥', ';', '¡', '¿', '\n', '```'];

export function findLastSeparatorIndex(text: string, separators = SEPARATORS): number {
  let lastIndex = -1;
  for (const separator of separators) {
    const index = text.lastIndexOf(separator);
    if (index > lastIndex) {
      lastIndex = index;
    }
  }
  return lastIndex;
}

/**
 * Anchors a dayjs instant to the user's IANA timezone when one is supplied,
 * so local-time special vars reflect the user's wall clock rather than the
 * server's. Falls back to the original instant for missing or invalid zones.
 */
function applyTimezone(value: dayjs.Dayjs, timezone?: string): dayjs.Dayjs {
  if (!timezone) {
    return value;
  }
  try {
    const zoned = value.tz(timezone);
    return zoned.isValid() ? zoned : value;
  } catch {
    return value;
  }
}

/**
 * Fields on the user object that may be expanded via
 * `{{LIBRECHAT_USER_<FIELD>}}` placeholders inside a prompt template
 * (e.g. modelSpecs `promptPrefix`, agent instructions, prompts).
 *
 * The set is intentionally limited to non-sensitive identity fields and
 * mirrors the core identity allowlist used by MCP/header placeholder
 * resolution in `@librechat/api`. Placeholders for fields that are missing
 * on the user object are left intact (matching the existing
 * `{{current_user}}` contract).
 */
export const librechatUserFields = ['id', 'name', 'username', 'email', 'provider', 'role'] as const;

export type LibreChatUserField = (typeof librechatUserFields)[number];

export type SpecialVarsUser = Partial<t.TUser> & {
  _id?: string | { toString?: () => string };
};

const LIBRECHAT_USER_PREFIX = 'librechat_user_';
const LIBRECHAT_USER_FIELD_SET = new Set<string>(librechatUserFields);
const SPECIAL_VAR_PATTERN =
  /{{\s*(current_date|current_datetime|iso_datetime|current_user|librechat_user_[a-z]+)\s*}}/gi;
const USER_VAR_PATTERN = /{{\s*(current_user|librechat_user_[a-z]+)\s*}}/gi;

/**
 * Returns true when `variable` (case-insensitive, trimmed) names an allowlisted
 * `LIBRECHAT_USER_<FIELD>` prompt placeholder.
 */
export function isLibreChatUserVar(variable: string): boolean {
  const normalized = variable.trim().toLowerCase();
  if (!normalized.startsWith(LIBRECHAT_USER_PREFIX)) {
    return false;
  }
  return LIBRECHAT_USER_FIELD_SET.has(normalized.slice(LIBRECHAT_USER_PREFIX.length));
}

function readUserField(user: SpecialVarsUser, field: LibreChatUserField): string | undefined {
  const raw = user[field];
  if (typeof raw === 'string' && raw !== '') {
    return raw;
  }
  if (field === 'id') {
    const rawId = raw !== undefined && raw !== null && raw !== '' ? raw : user._id;
    if (typeof rawId === 'string' && rawId !== '') {
      return rawId;
    }
    if (rawId != null && typeof rawId === 'object' && typeof rawId.toString === 'function') {
      const value = rawId.toString();
      if (value && value !== '[object Object]') {
        return value;
      }
    }
  }
  return undefined;
}

function resolveUserVarValue(user: SpecialVarsUser, normalizedName: string): string | undefined {
  if (normalizedName === 'current_user') {
    return readUserField(user, 'name');
  }
  if (!normalizedName.startsWith(LIBRECHAT_USER_PREFIX)) {
    return undefined;
  }
  const field = normalizedName.slice(LIBRECHAT_USER_PREFIX.length);
  if (!LIBRECHAT_USER_FIELD_SET.has(field)) {
    return undefined;
  }
  return readUserField(user, field as LibreChatUserField);
}

/**
 * Returns the distinct user-sourced values that `replaceSpecialVars` substitutes
 * into `text` for `{{current_user}}` and `{{LIBRECHAT_USER_<FIELD>}}`.
 */
export function extractResolvedUserVarValues({
  text,
  user,
}: {
  text: string;
  user?: SpecialVarsUser | null;
}): string[] {
  if (!text || !user || !text.includes('{{')) {
    return [];
  }
  const values: string[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(USER_VAR_PATTERN)) {
    const value = resolveUserVarValue(user, match[1].toLowerCase());
    if (value != null && !seen.has(value)) {
      seen.add(value);
      values.push(value);
    }
  }
  return values;
}

export function replaceSpecialVars({
  text,
  user,
  now: inputNow,
  timezone,
}: {
  text: string;
  user?: SpecialVarsUser | null;
  now?: string | number | Date;
  timezone?: string;
}) {
  if (!text || !text.includes('{{')) {
    return text;
  }

  let cachedNow: dayjs.Dayjs | undefined;
  const getNow = () => {
    if (!cachedNow) {
      cachedNow = applyTimezone(inputNow != null ? dayjs(inputNow) : dayjs(), timezone);
    }
    return cachedNow;
  };

  return text.replace(SPECIAL_VAR_PATTERN, (match, rawName: string) => {
    const name = rawName.toLowerCase();
    switch (name) {
      case 'current_date': {
        const now = getNow();
        return `${now.format('YYYY-MM-DD')} (${now.format('dddd')})`;
      }
      case 'current_datetime': {
        const now = getNow();
        return `${now.format('YYYY-MM-DD HH:mm:ss Z')} (${now.format('dddd')})`;
      }
      case 'iso_datetime':
        return getNow().toISOString();
      default:
        if (!user) {
          return match;
        }
        return resolveUserVarValue(user, name) ?? match;
    }
  });
}

/**
 * Parsed ephemeral agent ID result
 */
export type ParsedEphemeralAgentId = {
  endpoint: string;
  model: string;
  sender?: string;
  index?: number;
};

/**
 * Resolves the display label ("sender") for an ephemeral agent:
 * `modelLabel` (user/preset) → model spec's `label` → endpoint config's
 * `modelDisplayLabel` → `''` (lets consumers fall back to the model name).
 */
export function getEphemeralSender({
  modelLabel,
  specLabel,
  modelDisplayLabel,
  lang,
}: {
  modelLabel?: string | null;
  specLabel?: s.LocalizedStringInput | null;
  modelDisplayLabel?: string | null;
  lang?: s.LocalizedLocaleInput;
}): string {
  let resolvedSpecLabel: string | undefined;
  if (typeof specLabel === 'string') {
    resolvedSpecLabel = specLabel;
  } else if (specLabel != null) {
    resolvedSpecLabel = resolveLocalizedString(specLabel, lang) || undefined;
  }
  return modelLabel ?? resolvedSpecLabel ?? modelDisplayLabel ?? '';
}

/** Built-in endpoints; anything else in `endpoint` is a custom endpoint's own name. */
const builtInEndpoints = new Set<string>(Object.values(EModelEndpoint));

/**
 * Whether a persisted `sender` is a label someone configured rather than the
 * model-derived name `getResponseSender` produces.
 *
 * The sender is the one thing that records which it was: `resolveSender` writes an
 * agent's name, then the `getEphemeralSender` chain (`modelLabel` → a model spec's
 * `label` → an endpoint's `modelDisplayLabel`), and falls back to `getResponseSender`
 * only when none of those is set. Asking the message rather than the conversation
 * settles three things a settings lookup cannot: labels that live in config a caller
 * may not hold, labels an endpoint ignores (Anthropic keeps reading `Claude` whatever
 * `chatGptLabel` says, and matches here), and labels changed since the message was
 * written — its header still shows the sender it was written under.
 *
 * Equality is the test, so the only way to be wrong is a stored name that no longer
 * matches what the current heuristics produce, which withholds a model rather than
 * revealing one.
 */
export const isConfiguredSender = ({
  sender,
  endpoint,
  endpointType,
  model,
  isCreatedByUser,
}: {
  sender?: string | null;
  endpoint?: EModelEndpoint | string | null;
  endpointType?: EModelEndpoint | string | null;
  model?: string | null;
  isCreatedByUser?: boolean | null;
}): boolean => {
  /** A user turn is headed by the person who wrote it, so it has no model to withhold
   *  and its `User` sender would never match a derived name. */
  if (isCreatedByUser === true) {
    return false;
  }
  /** Agent and retired endpoint replies use the authored sender, not a model label. */
  if (isAgentsEndpoint(endpoint) || isRetiredEndpoint(endpoint)) {
    return true;
  }
  if (sender == null || sender === '') {
    return false;
  }
  /** A custom endpoint carries its own configured name in `endpoint`, which
   *  `getResponseSender` recognizes only through `endpointType`. */
  const resolvedType =
    endpointType ??
    (endpoint != null && !builtInEndpoints.has(endpoint) ? EModelEndpoint.custom : undefined);
  const derived = getResponseSender({
    endpoint: endpoint as EModelEndpoint,
    endpointType: resolvedType as EModelEndpoint,
    model,
  });
  /** An endpoint this cannot name — an older message stored without one, say — says
   *  nothing either way, and reading that silence as "configured" would withhold the
   *  model from every unlabelled row it reached. */
  if (derived === '') {
    return false;
  }
  return sender !== derived;
};

const EPHEMERAL_INDEX_PATTERN = /____(\d+)$/;
// Leading `__` is rejected by legacy `parseEphemeralAgentId` (empty endpoint),
// so `__v2__` is strictly disjoint from all valid already-stored legacy IDs.
const ESCAPED_EPHEMERAL_PREFIX = '__v2__';
const NEEDS_EPHEMERAL_ESCAPE = /:|__|^_|_$/;

/**
 * Escapes delimiter-colliding sequences in a v2 ephemeral agent ID segment:
 * `%` and `:` (reserved in graph node names) plus leading/trailing underscores
 * and runs of two or more underscores that would collide with `__`, `___`, or
 * `____` separators.
 */
function escapeEphemeralSegment(value: string): string {
  return value
    .replace(/[%:]/g, (ch) => (ch === '%' ? '%25' : '%3A'))
    .replace(/_{2,}|^_|_$/g, (underscores) => '%5F'.repeat(underscores.length));
}

/**
 * Single-pass decoder for a v2 escaped ephemeral agent ID segment.
 * Only called for IDs carrying `ESCAPED_EPHEMERAL_PREFIX`, so legacy IDs keep
 * literal `%25`, `%3A`, and `%5F` sequences intact.
 */
function unescapeEphemeralSegment(value: string): string {
  return value.replace(/%(25|3A|5F)/g, (match) => {
    switch (match) {
      case '%25':
        return '%';
      case '%3A':
        return ':';
      case '%5F':
        return '_';
      default:
        return match;
    }
  });
}

/**
 * Encodes an ephemeral agent ID from endpoint, model, optional sender, and optional index.
 * Uses `__` between endpoint and model, `___` before sender, and `____` before index.
 * When any segment contains `:` (reserved in graph node names), leading/trailing underscores,
 * or runs of two or more underscores, the ID is prefixed with `__v2__` and segments are
 * percent-escaped so round-tripping is lossless while ordinary IDs keep their legacy form.
 *
 * Format: [__v2__]endpoint__model[___sender][____index]
 *
 * @example
 * encodeEphemeralAgentId({ endpoint: 'openAI', model: 'gpt-4o', sender: 'GPT-4o' })
 * // => 'openAI__gpt-4o___GPT-4o'
 *
 * @example
 * encodeEphemeralAgentId({ endpoint: 'openAI', model: 'gpt-4o', sender: 'GPT-4o', index: 1 })
 * // => 'openAI__gpt-4o___GPT-4o____1'
 */
export function encodeEphemeralAgentId({
  endpoint,
  model,
  sender,
  index,
}: {
  endpoint: string;
  model: string;
  sender?: string;
  index?: number;
}): string {
  const needsEscape =
    NEEDS_EPHEMERAL_ESCAPE.test(endpoint) ||
    NEEDS_EPHEMERAL_ESCAPE.test(model) ||
    (sender != null && sender !== '' && NEEDS_EPHEMERAL_ESCAPE.test(sender));

  const encodedEndpoint = needsEscape ? escapeEphemeralSegment(endpoint) : endpoint;
  const encodedModel = needsEscape ? escapeEphemeralSegment(model) : model;
  const prefix = needsEscape ? ESCAPED_EPHEMERAL_PREFIX : '';
  const base = `${prefix}${encodedEndpoint}__${encodedModel}`;
  let result = base;
  if (sender) {
    // Use ___ as separator before sender to distinguish from __ between endpoint and model
    const encodedSender = needsEscape ? escapeEphemeralSegment(sender) : sender;
    result = `${base}___${encodedSender}`;
  }
  if (index != null) {
    // Use ____ (4 underscores) as separator for index
    result = `${result}____${index}`;
  }
  return result;
}

/**
 * Parses an ephemeral agent ID back into its components.
 * Returns undefined if the ID doesn't match the expected format.
 * Compatible with both `__v2__` escaped IDs and legacy IDs that encoded `:` as `__`.
 *
 * Format: [__v2__]endpoint__model[___sender][____index]
 * - ____ (4 underscores) separates optional numeric index suffix
 * - ___ (triple underscore) separates model from optional sender
 * - __ (double underscore) separates endpoint from model (and replaced : in legacy IDs)
 *
 * @example
 * parseEphemeralAgentId('openAI__gpt-4o___GPT-4o')
 * // => { endpoint: 'openAI', model: 'gpt-4o', sender: 'GPT-4o' }
 *
 * @example
 * parseEphemeralAgentId('openAI__gpt-4o___GPT-4o____1')
 * // => { endpoint: 'openAI', model: 'gpt-4o', sender: 'GPT-4o', index: 1 }
 */
export function parseEphemeralAgentId(agentId: string): ParsedEphemeralAgentId | undefined {
  const isEscaped = agentId.startsWith(ESCAPED_EPHEMERAL_PREFIX);
  let workingId = isEscaped ? agentId.slice(ESCAPED_EPHEMERAL_PREFIX.length) : agentId;

  if (!workingId.includes('__')) {
    return undefined;
  }

  // First check for numeric index suffix (separated by ____)
  let index: number | undefined;
  const suffixMatch = EPHEMERAL_INDEX_PATTERN.exec(workingId);
  if (suffixMatch) {
    index = parseInt(suffixMatch[1], 10);
    workingId = workingId.slice(0, suffixMatch.index);
  }

  // Check for sender (separated by first ___)
  let sender: string | undefined;
  let mainPart = workingId;
  const senderSepIndex = workingId.indexOf('___');
  if (senderSepIndex !== -1) {
    mainPart = workingId.slice(0, senderSepIndex);
    const rawSender = workingId.slice(senderSepIndex + 3);
    sender = isEscaped ? unescapeEphemeralSegment(rawSender) : rawSender.replace(/__/g, ':');
  }

  const [rawEndpoint, ...rawModelParts] = mainPart.split('__');
  if (!rawEndpoint || rawModelParts.length === 0) {
    return undefined;
  }

  if (isEscaped) {
    if (rawModelParts.length !== 1) {
      return undefined;
    }
    return {
      endpoint: unescapeEphemeralSegment(rawEndpoint),
      model: unescapeEphemeralSegment(rawModelParts[0]),
      sender,
      index,
    };
  }

  // Restore colons in model name for legacy IDs (model names can contain colons like claude-3:opus)
  const model = rawModelParts.join(':');
  return { endpoint: rawEndpoint, model, sender, index };
}

/**
 * Checks if an agent ID represents an ephemeral (non-saved) agent.
 * Real agent IDs always start with "agent_", so anything else is ephemeral.
 */
export function isEphemeralAgentId(agentId: string | null | undefined): boolean {
  return !agentId?.startsWith('agent_');
}

/**
 * Strips the index suffix (____N) from an agent ID if present.
 * Works with both ephemeral and real agent IDs.
 *
 * @example
 * stripAgentIdSuffix('agent_abc123____1') // => 'agent_abc123'
 * stripAgentIdSuffix('openAI__gpt-4o___GPT-4o____1') // => 'openAI__gpt-4o___GPT-4o'
 * stripAgentIdSuffix('agent_abc123') // => 'agent_abc123' (unchanged)
 */
export { stripAgentIdSuffix } from './agents/identity';

/**
 * Appends an index suffix (____N) to an agent ID.
 * Used to distinguish parallel agents with the same base ID.
 *
 * @example
 * appendAgentIdSuffix('agent_abc123', 1) // => 'agent_abc123____1'
 * appendAgentIdSuffix('openAI__gpt-4o___GPT-4o', 1) // => 'openAI__gpt-4o___GPT-4o____1'
 */
export { appendAgentIdSuffix } from './agents/identity';

import { createHash } from 'node:crypto';
import { logger } from '@librechat/data-schemas';
import { Providers, isOpenAILike } from '@librechat/agents';
import {
  ProviderId,
  EModelEndpoint,
  ReasoningEffort,
  ReasoningParameterFormat,
  removeNullishValues,
  prefersResponsesApiByModel,
  openAICacheOptionsSchema,
  supportsAdaptiveThinking,
  gpt6Tier,
  isGpt6Cyber,
  alwaysReasons,
  supportsProMode,
} from 'librechat-data-provider';
import type { BindToolsInput } from '@librechat/agents/langchain/language_models/chat_models';
import type { AzureOpenAIInput } from '@librechat/agents/langchain/openai';
import type { SettingDefinition } from 'librechat-data-provider';
import type { OpenAI } from 'openai';
import type * as t from '~/types';
import {
  sanitizeModelName,
  constructAzureURL,
  isCanonicalAzureURL,
  isCanonicalAzureV1URL,
  getAzureDeploymentName,
  constructAzureChatBasePath,
  canDefaultToAzureResponses,
  constructAzureInstanceBasePath,
} from '~/utils/azure';
import {
  PROMPT_CACHE_ADMIN_FIELDS,
  PROMPT_CACHE_WIRE_FIELDS,
  PROMPT_CACHE_LEVERS,
  PROMPT_CACHE_KEY_LEVER,
  PROMPT_CACHE_RETENTION_LEVER,
  PROMPT_CACHE_EXPLICIT_LEVER,
  isPromptCacheLeverDropped,
} from './promptCache';
import { providerFromBaseURL } from '~/endpoints/custom/providers';
import { isEnabled } from '~/utils/common';

type OpenAILLMConfig = Omit<Partial<t.OAIClientOptions>, 'verbosity'> &
  Omit<Partial<t.OpenAIParameters>, 'verbosity'> &
  Omit<Partial<AzureOpenAIInput>, 'verbosity'> & {
    verbosity?: string | null;
  };

export const knownOpenAIParams: Set<string> = new Set([
  // Constructor/Instance Parameters
  'model',
  'modelName',
  'temperature',
  'topP',
  'frequencyPenalty',
  'presencePenalty',
  'n',
  'logitBias',
  'stop',
  'stopSequences',
  'user',
  'timeout',
  'stream',
  'maxTokens',
  'maxCompletionTokens',
  'logprobs',
  'topLogprobs',
  'apiKey',
  'organization',
  'audio',
  'modalities',
  'reasoning',
  'zdrEnabled',
  'service_tier',
  'supportsStrictToolCalling',
  'useResponsesApi',
  /**
   * Prompt caching. These are LangChain constructor fields that serialize to
   * `prompt_cache_key` / `prompt_cache_retention`, and the agents SDK field that emits
   * `prompt_cache_options` plus the explicit breakpoints.
   */
  'promptCacheKey',
  'promptCacheRetention',
  'promptCacheExplicit',
  'configuration',
  // Call-time Options
  'tools',
  'tool_choice',
  'functions',
  'function_call',
  'response_format',
  'seed',
  'stream_options',
  'parallel_tool_calls',
  'strict',
  'prediction',
  'promptIndex',
  // Responses API specific
  'text',
  'truncation',
  'include',
  'previous_response_id',
  // LangChain specific
  '__includeRawResponse',
  'maxConcurrency',
  'maxRetries',
  'verbose',
  'streaming',
  'streamUsage',
  'disableStreaming',
]);

function hasReasoningParams({
  reasoning_effort,
  reasoning_summary,
  reasoning_mode,
  reasoning_context,
}: {
  reasoning_effort?: string | null;
  reasoning_summary?: string | null;
  reasoning_mode?: string | null;
  reasoning_context?: string | null;
}): boolean {
  return (
    (reasoning_effort != null && reasoning_effort !== '') ||
    (reasoning_summary != null && reasoning_summary !== '') ||
    (reasoning_mode != null && reasoning_mode !== '') ||
    (reasoning_context != null && reasoning_context !== '')
  );
}

function getReasoningObject({
  reasoningEffort,
  reasoningSummary,
  reasoningMode,
  reasoningContext,
}: {
  reasoningEffort?: OpenAILLMConfig['reasoning_effort'];
  reasoningSummary?: OpenAILLMConfig['reasoning_summary'];
  reasoningMode?: OpenAILLMConfig['reasoning_mode'];
  reasoningContext?: OpenAILLMConfig['reasoning_context'];
}): OpenAI.Reasoning {
  return removeNullishValues(
    {
      effort: reasoningEffort,
      summary: reasoningSummary,
      mode: reasoningMode,
      context: reasoningContext,
    },
    true,
  ) as OpenAI.Reasoning;
}

function isOpenAIEndpoint(endpoint?: EModelEndpoint | string | null): boolean {
  return endpoint === EModelEndpoint.openAI || endpoint === EModelEndpoint.azureOpenAI;
}

const reasoningModelPattern = /(?:^|[/._-])(?:o\d|gpt-(?:[5-9]|\d{2,})|gpt-oss)(?:[-.]|$)/i;
/** ChatGPT's `-chat` and the `-search` snapshots do not reason, and the o1
 * previews reason without taking an effort. */
const effortlessPattern = /-(?:chat|search)(?:[-.]|$)|(?:^|[/._-])o1-(?:mini|preview)(?:[-.]|$)/i;
/** GPT-5.1 and later GPT-5 releases. */
const versionedGpt5Pattern = /(?:^|[/._-])gpt-5\.\d/i;

/**
 * Whether an OpenAI model takes a reasoning effort: the o-series, GPT-5 onward
 * and gpt-oss. Other models, such as GPT-4o, GPT-4.1, `gpt-5-chat-latest` and
 * `o1-mini`, reject the parameter, so a stored effort must not reach them.
 */
export function takesReasoningEffort(model?: string | null): boolean {
  return (
    typeof model === 'string' && reasoningModelPattern.test(model) && !effortlessPattern.test(model)
  );
}

/**
 * Whether a model takes sampling controls only at effort `none` and rejects
 * them beside any other effort: GPT-5.1 and later, and a deployment known only
 * by its declared efforts, whose name cannot say which model it runs.
 */
export function limitsSamplingToNoEffort(
  model?: string | null,
  reasoningEfforts?: readonly string[],
): boolean {
  return (
    versionedGpt5Pattern.test(model ?? '') ||
    (reasoningEfforts != null && !takesReasoningEffort(model))
  );
}

/**
 * GPT-5.6 models reason by default and reject function tools alongside
 * reasoning in `/v1/chat/completions` (400: "To use function tools, use
 * /v1/responses or set reasoning_effort to 'none'"). Tools are bound after
 * config time, so a Chat Completions request with tools fails unless the
 * effort is `none`, including when the user chose nothing. GPT-5.6 therefore
 * defaults to the Responses API, which carries the selected effort as
 * `reasoning.effort`. Azure rejects them only when an effort is sent.
 */
const responsesApiRequiredPattern = /\bgpt-5\.6\b/;

/** Native model defaults apply only to canonical Azure transports; gateways
 * may implement a different API contract even for the same model name. */
function isCanonicalAzureBaseURL(baseURL?: string | null, azure?: false | t.AzureOptions): boolean {
  if (!baseURL) {
    return Boolean(azure);
  }
  return azure
    ? isCanonicalAzureURL(constructAzureURL({ baseURL, azureOptions: azure }))
    : isCanonicalAzureV1URL(baseURL);
}

function requiresResponsesApi(model?: string): boolean {
  return typeof model === 'string' && responsesApiRequiredPattern.test(model);
}

/**
 * The GPT-5.6 Responses API default is first-party OpenAI only. A
 * `reverseProxyUrl`/`directEndpoint` gateway sets a custom base URL and may
 * expose only `/v1/chat/completions`, so it keeps its configured path.
 */
function isCanonicalOpenAIBaseURL(baseURL?: string | null): boolean {
  if (!baseURL) {
    return true;
  }
  try {
    return /(^|\.)api\.openai\.com$/i.test(new URL(baseURL).hostname);
  } catch {
    return false;
  }
}

/**
 * A `directEndpoint` sends every request to its configured URL, whichever API
 * the SDK selected, so a URL naming Chat Completions fixes the request schema
 * along with the destination.
 */
function isExactChatCompletionsURL(directEndpoint?: boolean, baseURL?: string | null): boolean {
  if (directEndpoint !== true || !baseURL) {
    return false;
  }
  try {
    return /\/chat\/completions\/?$/.test(new URL(baseURL).pathname);
  } catch {
    return false;
  }
}

/** Only releases with documented 12-hour writes and a matching billing rate. */
const cacheModels = new Set([
  'gpt-5.6',
  'gpt-5.6-sol',
  'gpt-5.6-terra',
  'gpt-5.6-luna',
  'gpt-5.6-cyber',
  'gpt-6-astra',
  'gpt-6-sol',
  'gpt-6-luna',
  'gpt-6-cyber',
  'gpt-6-rosalind',
  'gpt-6.1-sol',
  'gpt-6.1-terra',
  'gpt-6.2-astra',
  'gpt-6.2-cyber',
  'gpt-6.2-sol',
  'gpt-6.3-astra',
]);

/** Match the SDK's URL precedence, including an implicit LangSmith gateway. */
export function usesOpenAIHost(
  baseURL?: string | null,
  canonical: typeof isCanonicalOpenAIBaseURL = isCanonicalOpenAIBaseURL,
): boolean {
  const url = baseURL || process.env.OPENAI_API_BASE || process.env.OPENAI_BASE_URL;
  if (url) {
    return canonical(url);
  }
  const gateway = process.env.LANGSMITH_GATEWAY;
  return !gateway || /^(false|0|no)$/i.test(gateway);
}

function usesNativeCacheHost(baseURL?: string | null): boolean {
  return usesOpenAIHost(baseURL, (url) => /^https:\/\/api\.openai\.com\/v1\/?$/i.test(url ?? ''));
}

export function supportsCacheLifetime(model?: string, baseURL?: string | null): boolean {
  return (
    typeof model === 'string' &&
    cacheModels.has(model.replace(/-\d{4}-\d{2}-\d{2}$/, '')) &&
    usesNativeCacheHost(baseURL)
  );
}

export function isNativeCyberRequest({
  model,
  endpoint,
  baseURL,
  azure,
  useOpenRouter,
}: {
  model?: string;
  endpoint?: string | null;
  baseURL?: string | null;
  azure?: false | t.AzureOptions;
  useOpenRouter?: boolean;
}): boolean {
  if (
    !isGpt6Cyber(model) ||
    useOpenRouter ||
    azure ||
    (endpoint !== EModelEndpoint.openAI && baseURL == null)
  ) {
    return false;
  }
  return usesOpenAIHost(baseURL);
}

function removeReasoningField(target: Record<string, unknown>, field: string) {
  const { reasoning } = target;
  if (reasoning == null || typeof reasoning !== 'object' || Array.isArray(reasoning)) {
    return;
  }

  const rest = { ...(reasoning as Record<string, unknown>) };
  delete rest[field];
  if (Object.keys(rest).length === 0) {
    delete target.reasoning;
    return;
  }

  target.reasoning = rest;
}

export function removeReasoningPayload(target: Record<string, unknown>): void {
  delete target.reasoning;
  delete target.reasoning_effort;
  delete target.include_reasoning;
}

function deleteConfigParam({
  param,
  llmConfig,
  modelKwargs,
}: {
  param: string;
  llmConfig: OpenAILLMConfig;
  modelKwargs: Record<string, unknown>;
}) {
  if (param === 'top_p' || param === 'topP') {
    delete llmConfig.topP;
    delete llmConfig.top_p;
    delete modelKwargs.topP;
    delete modelKwargs.top_p;
    return;
  }
  if (param === 'reasoning_effort') {
    removeReasoningPayload(llmConfig as Record<string, unknown>);
    removeReasoningPayload(modelKwargs);
    return;
  }

  if (param === 'reasoning_summary') {
    delete (llmConfig as Record<string, unknown>).reasoning_summary;
    delete modelKwargs.reasoning_summary;
    removeReasoningField(llmConfig as Record<string, unknown>, 'summary');
    removeReasoningField(modelKwargs, 'summary');
    return;
  }

  if (param === 'reasoning_mode') {
    delete (llmConfig as Record<string, unknown>).reasoning_mode;
    delete modelKwargs.reasoning_mode;
    removeReasoningField(llmConfig as Record<string, unknown>, 'mode');
    removeReasoningField(modelKwargs, 'mode');
    return;
  }

  if (param === 'reasoning_context') {
    delete (llmConfig as Record<string, unknown>).reasoning_context;
    delete modelKwargs.reasoning_context;
    removeReasoningField(llmConfig as Record<string, unknown>, 'context');
    removeReasoningField(modelKwargs, 'context');
    return;
  }

  if (param in llmConfig) {
    delete llmConfig[param as keyof t.OAIClientOptions];
  }
  if (param in modelKwargs) {
    delete modelKwargs[param];
  }
}

const openRouterAnthropicVerbosityByEffort: Record<
  string,
  NonNullable<OpenAILLMConfig['verbosity']>
> = {
  minimal: 'low',
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'xhigh',
  max: 'max',
};

function isStringVerbosity(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}

function applyVerbosityParam({
  value,
  override,
  llmConfig,
  modelKwargs,
  useOpenRouter,
}: {
  value: unknown;
  override: boolean;
  llmConfig: OpenAILLMConfig;
  modelKwargs: Record<string, unknown>;
  useOpenRouter?: boolean;
}): boolean {
  if (!isStringVerbosity(value)) {
    return false;
  }

  if (useOpenRouter && (override || llmConfig.verbosity === undefined)) {
    llmConfig.verbosity = value;
    return false;
  }

  if (useOpenRouter) {
    return false;
  }

  if (!override && modelKwargs.verbosity !== undefined) {
    return true;
  }

  modelKwargs.verbosity = value;
  return true;
}

function isOpenRouterAnthropicAdaptiveModel(model?: string | null): boolean {
  if (typeof model !== 'string') {
    return false;
  }
  const normalizedModel = normalizeOpenRouterModel(model);
  return normalizedModel.startsWith('anthropic/') && supportsAdaptiveThinking(model);
}

function normalizeOpenRouterModel(model: string): string {
  return model.toLowerCase().replace(/^~/, '');
}

function isOpenRouterClaude46Model(model: string): boolean {
  const normalizedModel = normalizeOpenRouterModel(model);
  return (
    /claude[-.](?:opus|sonnet)[-.]4[-.]6/.test(normalizedModel) ||
    /claude[-.]4[-.]6[-.](?:opus|sonnet)/.test(normalizedModel)
  );
}

function getOpenRouterAnthropicVerbosity(
  reasoningEffort?: string | null,
  model?: string | null,
): OpenAILLMConfig['verbosity'] | undefined {
  if (!reasoningEffort) {
    return undefined;
  }
  const verbosity = openRouterAnthropicVerbosityByEffort[reasoningEffort];
  if (verbosity !== 'xhigh' || typeof model !== 'string') {
    return verbosity;
  }
  return isOpenRouterClaude46Model(model) ? 'max' : 'xhigh';
}

function applyOpenRouterReasoningConfig({
  model,
  llmConfig,
  modelKwargs,
  reasoningEffort,
}: {
  model?: string | null;
  llmConfig: OpenAILLMConfig;
  modelKwargs: Record<string, unknown>;
  reasoningEffort?: string | null;
}): boolean {
  if (!hasReasoningParams({ reasoning_effort: reasoningEffort })) {
    llmConfig.include_reasoning = true;
    return false;
  }

  if (!isOpenRouterAnthropicAdaptiveModel(model)) {
    modelKwargs.reasoning = { effort: reasoningEffort };
    return true;
  }

  const adaptiveVerbosity = getOpenRouterAnthropicVerbosity(reasoningEffort, model);
  if (adaptiveVerbosity != null && llmConfig.verbosity == null) {
    llmConfig.verbosity = adaptiveVerbosity;
  }

  if (reasoningEffort === 'none') {
    llmConfig.include_reasoning = false;
    return false;
  }

  modelKwargs.reasoning = { enabled: true };
  return true;
}

/**
 * Translates a scalar `reasoning_effort` parameter into the reasoning fields an
 * already-resolved OpenAI-compatible client honors, for callers that layer
 * their own parameters on top of a client configuration built elsewhere
 * (summarization reusing the agent's client options).
 *
 * The override has to land in *top-level* fields. A nested `modelKwargs`
 * fragment would replace the inherited `modelKwargs` wholesale, and a scalar
 * `reasoning_effort` is dropped outright: LangChain reads only `reasoning` from
 * constructor fields — `reasoning_effort` is a call-time option. `reasoning` is
 * the one shape every OpenAI-compatible client honors, since Chat Completions
 * re-emits it as `reasoning_effort`, the Responses API sends it as-is, and
 * `ChatOpenRouter` merges it over an inherited `modelKwargs.reasoning`.
 *
 * Mirrors {@link applyOpenRouterReasoningConfig} for OpenRouter's adaptive
 * Anthropic models, where effort is expressed as `verbosity` rather than
 * `reasoning.effort`. Non-OpenAI-compatible providers are left untouched:
 * they have no `reasoning_effort` concept to translate into.
 */
export function resolveReasoningParams({
  provider,
  model,
  parameters,
}: {
  provider?: string | null;
  model?: string | null;
  parameters?: Record<string, unknown>;
}): Record<string, unknown> | undefined {
  if (parameters == null || provider == null) {
    return parameters;
  }

  const reasoningEffort = parameters.reasoning_effort;
  if (typeof reasoningEffort !== 'string' || reasoningEffort === ReasoningEffort.unset) {
    return parameters;
  }

  const isOpenRouter = provider.toLowerCase() === Providers.OPENROUTER;
  if (!isOpenRouter && !isOpenAILike(provider as Providers)) {
    return parameters;
  }

  const resolved = { ...parameters };
  delete resolved.reasoning_effort;

  if (isOpenRouter && isOpenRouterAnthropicAdaptiveModel(model)) {
    /** Adaptive thinking is disabled through the object itself: the inherited
     * `modelKwargs.reasoning` would otherwise keep it enabled, which the main
     * flow's `include_reasoning: false` cannot undo. */
    if (reasoningEffort === ReasoningEffort.none) {
      resolved.reasoning = { enabled: false };
      return resolved;
    }
    const adaptiveVerbosity = getOpenRouterAnthropicVerbosity(reasoningEffort, model);
    if (adaptiveVerbosity != null && resolved.verbosity == null) {
      resolved.verbosity = adaptiveVerbosity;
    }
    resolved.reasoning = { enabled: true };
    return resolved;
  }

  const inherited = resolved.reasoning;
  const base =
    inherited != null && typeof inherited === 'object' && !Array.isArray(inherited)
      ? (inherited as Record<string, unknown>)
      : undefined;
  resolved.reasoning = { ...base, effort: reasoningEffort };
  return resolved;
}

const samplingKeys = [
  'temperature',
  'topP',
  'top_p',
  'logprobs',
  'topLogprobs',
  'top_logprobs',
] as const;

/** Clears the sampling controls from request options layered over inherited
 * ones: an explicit undefined replaces an inherited value, and `modelKwargs`
 * and `include` are copied without them. */
export function clearSamplingControls(
  parameters: Record<string, unknown>,
  inherited?: Record<string, unknown>,
): Record<string, unknown> {
  const effective = { ...inherited, ...parameters };
  const cleared: Record<string, unknown> = { ...parameters };
  for (const key of samplingKeys) {
    cleared[key] = undefined;
  }
  const kwargs = effective.modelKwargs;
  if (kwargs != null && typeof kwargs === 'object' && !Array.isArray(kwargs)) {
    const copy = { ...(kwargs as Record<string, unknown>) };
    for (const key of samplingKeys) {
      delete copy[key];
    }
    cleared.modelKwargs = copy;
  }
  if (Array.isArray(effective.include)) {
    cleared.include = effective.include.filter((value) => value !== 'message.output_text.logprobs');
  }
  return cleared;
}

/**
 * Removes what GPT-6 releases that always reason reject.
 * Mutates request copies; explicit undefined values clear inherited summary options.
 */
export function applyReasoningOnlyConstraints(
  model: string | undefined,
  parameters: Record<string, unknown>,
  inherited?: Record<string, unknown>,
): void {
  const effective = inherited ? { ...inherited, ...parameters } : parameters;
  const targets = [effective];
  const kwargs = effective.modelKwargs;
  if (kwargs != null && typeof kwargs === 'object' && !Array.isArray(kwargs)) {
    const copy = { ...kwargs };
    effective.modelKwargs = copy;
    targets.push(copy);
  }
  for (const target of targets) {
    if (target.reasoning_effort === 'none' || target.reasoning_effort === 'minimal') {
      target.reasoning_effort = 'low';
    }
    const reasoning = target.reasoning;
    if (reasoning != null && typeof reasoning === 'object') {
      const copy: Record<string, unknown> = { ...reasoning };
      if (copy.effort === 'none' || copy.effort === 'minimal') copy.effort = 'low';
      if (copy.mode === 'pro' && !supportsProMode(model)) delete copy.mode;
      target.reasoning = Object.keys(copy).length > 0 ? copy : undefined;
    }
    for (const key of samplingKeys) delete target[key];
    if (Array.isArray(target.include)) {
      target.include = target.include.filter((value) => value !== 'message.output_text.logprobs');
    }
  }
  if (inherited) {
    for (const key of [
      'reasoning',
      'reasoning_effort',
      'modelKwargs',
      'include',
      ...samplingKeys,
    ]) {
      parameters[key] = effective[key];
    }
  }
}

function applyReasoningConfig({
  endpoint,
  llmConfig,
  modelKwargs,
  reasoningEffort,
  reasoningFormat,
  reasoningSummary,
  reasoningMode,
  reasoningContext,
}: {
  endpoint?: EModelEndpoint | string | null;
  llmConfig: OpenAILLMConfig;
  modelKwargs: Record<string, unknown>;
  reasoningEffort?: OpenAILLMConfig['reasoning_effort'];
  reasoningFormat?: ReasoningParameterFormat;
  reasoningSummary?: OpenAILLMConfig['reasoning_summary'];
  reasoningMode?: OpenAILLMConfig['reasoning_mode'];
  reasoningContext?: OpenAILLMConfig['reasoning_context'];
}): boolean {
  if (
    !hasReasoningParams({
      reasoning_effort: reasoningEffort,
      reasoning_summary: reasoningSummary,
      reasoning_mode: reasoningMode,
      reasoning_context: reasoningContext,
    })
  ) {
    return false;
  }

  const reasoning = getReasoningObject({
    reasoningEffort,
    reasoningSummary,
    reasoningMode,
    reasoningContext,
  });
  if (reasoningFormat === ReasoningParameterFormat.disabled) {
    return false;
  }

  if (isOpenAIEndpoint(endpoint)) {
    if (llmConfig.useResponsesApi === true) {
      llmConfig.reasoning = reasoning;
      return false;
    }
    if (reasoningEffort) {
      llmConfig.reasoning_effort = reasoningEffort;
    }
    return false;
  }

  if (llmConfig.useResponsesApi === true) {
    modelKwargs.reasoning = reasoning;
    return true;
  }

  if (reasoningFormat === ReasoningParameterFormat.reasoningObject) {
    modelKwargs.reasoning = reasoning;
    return true;
  }

  if (reasoningEffort) {
    modelKwargs.reasoning_effort = reasoningEffort;
    return true;
  }

  return false;
}

function getModelKwargsText(modelKwargs: Record<string, unknown>): Record<string, unknown> {
  const { text } = modelKwargs;
  if (text == null || typeof text !== 'object' || Array.isArray(text)) {
    return {};
  }
  return text as Record<string, unknown>;
}

function applyResponsesVerbosity({
  llmConfig,
  modelKwargs,
  useOpenRouter,
}: {
  llmConfig: OpenAILLMConfig;
  modelKwargs: Record<string, unknown>;
  useOpenRouter?: boolean;
}): boolean {
  if (llmConfig.useResponsesApi !== true) {
    return false;
  }

  if (useOpenRouter && llmConfig.verbosity) {
    modelKwargs.text = {
      ...getModelKwargsText(modelKwargs),
      verbosity: llmConfig.verbosity,
    };
    delete llmConfig.verbosity;
    return true;
  }

  if (!useOpenRouter && modelKwargs.verbosity) {
    modelKwargs.text = {
      ...getModelKwargsText(modelKwargs),
      verbosity: modelKwargs.verbosity,
    };
    delete modelKwargs.verbosity;
    return true;
  }

  return false;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

function hasValidTextFormat(value: unknown): boolean {
  if (!isPlainRecord(value)) {
    return false;
  }

  const format = value.format;
  return isPlainRecord(format) && typeof format.type === 'string' && format.type.trim().length > 0;
}

/**
 * Converts a Chat Completions `response_format` into the Responses API `text.format`
 * shape (mirroring `@langchain/openai`'s `ChatOpenAIResponses.invocationParams`).
 */
function toResponsesTextFormat(responseFormat: unknown): Record<string, unknown> | undefined {
  if (!isPlainRecord(responseFormat)) {
    return undefined;
  }

  const { type } = responseFormat;
  if (typeof type !== 'string' || type.trim().length === 0) {
    return undefined;
  }

  if (type === 'json_schema' && isPlainRecord(responseFormat.json_schema)) {
    const jsonSchema = responseFormat.json_schema;
    if (jsonSchema.schema == null) {
      return undefined;
    }
    return {
      type: 'json_schema',
      schema: jsonSchema.schema,
      ...(jsonSchema.description !== undefined && { description: jsonSchema.description }),
      ...(jsonSchema.name !== undefined && { name: jsonSchema.name }),
      ...(jsonSchema.strict !== undefined && { strict: jsonSchema.strict }),
    };
  }

  return { ...responseFormat };
}

export function applyResponsesTextFormat({
  llmConfig,
  modelKwargs,
  dropParams,
}: {
  llmConfig: OpenAILLMConfig;
  modelKwargs: Record<string, unknown>;
  dropParams?: string[];
}): boolean {
  if (llmConfig.useResponsesApi !== true) {
    return false;
  }

  // A route that drops `text` owns the payload shape; never re-add it.
  if (dropParams?.includes('text')) {
    return false;
  }

  const configured = (llmConfig as Record<string, unknown>).text;
  const existing = getModelKwargsText(modelKwargs);
  const configuredResponseFormat = (llmConfig as Record<string, unknown>).response_format;
  const kwargsResponseFormat = modelKwargs.response_format;
  const hasResponseFormat = configuredResponseFormat != null || kwargsResponseFormat != null;

  if (hasResponseFormat) {
    if (hasValidTextFormat(existing)) {
      return false;
    }

    if (!('text' in modelKwargs)) {
      return false;
    }

    // `modelKwargs` is spread last by `@langchain/openai`, so a format-less or malformed
    // `modelKwargs.text` (e.g. `{}` or `{ verbosity }`) would wipe out `response_format`.
    const { format: _invalidFormat, ...existingRest } = existing;
    if (hasValidTextFormat(configured)) {
      modelKwargs.text = {
        ...(configured as Record<string, unknown>),
        ...existingRest,
        format: (configured as Record<string, unknown>).format,
      };
      return true;
    }

    if (Object.keys(existingRest).length > 0) {
      const derivedFormat = toResponsesTextFormat(kwargsResponseFormat ?? configuredResponseFormat);
      if (derivedFormat != null) {
        modelKwargs.text = { ...existingRest, format: derivedFormat };
        return true;
      }
    }

    delete modelKwargs.text;
    return false;
  }

  if (hasValidTextFormat(existing)) {
    if (isPlainRecord(configured)) {
      modelKwargs.text = { ...configured, ...existing };
      return true;
    }
    return false;
  }

  // `ChatOpenAIResponses` ignores constructor-level `text` and spreads `modelKwargs` last,
  // so copy a configured valid `llmConfig.text` into `modelKwargs.text` (preserving any
  // sibling fields like `verbosity` from `modelKwargs.text` while keeping the valid format).
  if (hasValidTextFormat(configured)) {
    const { format: _invalidFormat, ...existingRest } = existing;
    modelKwargs.text = {
      ...(configured as Record<string, unknown>),
      ...existingRest,
      format: (configured as Record<string, unknown>).format,
    };
    return true;
  }

  // The SDK emits an empty text object by default, and some OpenAI-compatible servers
  // (e.g. LM Studio) reject a text object without a valid format, so stamp a plain-text one.
  // A configured text value without a valid format is merged so its fields survive on the wire,
  // where modelKwargs outranks the SDK call options. See lmstudio-ai/lmstudio-bug-tracker#1576.
  const base = isPlainRecord(configured) ? configured : {};
  modelKwargs.text = { ...base, ...existing, format: { type: 'text' } };
  return true;
}

/**
 * Extracts default parameters from customParams.paramDefinitions
 * @param paramDefinitions - Array of parameter definitions with key and default values
 * @returns Record of default parameters
 */
export function extractDefaultParams(
  paramDefinitions?: Partial<SettingDefinition>[],
): Record<string, unknown> | undefined {
  if (!paramDefinitions || !Array.isArray(paramDefinitions)) {
    return undefined;
  }

  const defaults: Record<string, unknown> = {};
  for (let i = 0; i < paramDefinitions.length; i++) {
    const param = paramDefinitions[i];
    if (param.key !== undefined && param.default !== undefined) {
      defaults[param.key] = param.default;
    }
  }
  return defaults;
}

/**
 * Applies default parameters to the target object only if the field is undefined
 * @param target - The target object to apply defaults to
 * @param defaults - Record of default parameter values
 */
export function applyDefaultParams(
  target: Record<string, unknown>,
  defaults: Record<string, unknown>,
): void {
  for (const [key, value] of Object.entries(defaults)) {
    if (target[key] === undefined) {
      target[key] = value;
    }
  }
}

/**
 * Removes every administrator-owned prompt-cache field from one set of client options and
 * from any fallback client options nested under it.
 */
function stripPromptCacheControls(options: Record<string, unknown>): void {
  for (const field of PROMPT_CACHE_ADMIN_FIELDS) {
    delete options[field];
  }
  /**
   * The wire spellings too, wherever they can ride along.
   */
  const nested = options.modelKwargs;
  if (nested != null && typeof nested === 'object') {
    for (const field of [...PROMPT_CACHE_WIRE_FIELDS, ...PROMPT_CACHE_ADMIN_FIELDS]) {
      delete (nested as Record<string, unknown>)[field];
    }
  }
  for (const field of PROMPT_CACHE_WIRE_FIELDS) {
    delete options[field];
  }
  const fallbacks = options.fallbacks;
  if (!Array.isArray(fallbacks)) {
    return;
  }
  for (const fallback of fallbacks) {
    const nested = (fallback as { clientOptions?: unknown } | null)?.clientOptions;
    if (nested != null && typeof nested === 'object') {
      stripPromptCacheControls(nested as Record<string, unknown>);
    }
  }
}

export function getOpenAILLMConfig({
  azure,
  apiKey,
  baseURL,
  endpoint,
  streaming,
  addParams,
  dropParams,
  defaultParams,
  inferenceParameters,
  useOpenRouter,
  promptCacheKeyEnabled,
  promptCacheScope,
  promptCacheRetention,
  directEndpoint,
  requestIdentity,
  reasoningEfforts,
  silent = false,
  reasoningFormat = ReasoningParameterFormat.reasoningEffort,
  modelOptions: _modelOptions,
}: {
  apiKey: string;
  streaming: boolean;
  requestIdentity?: t.OpenAIConfigOptions['requestIdentity'];
  reasoningEfforts?: t.OpenAIConfigOptions['reasoningEfforts'];
  baseURL?: string | null;
  endpoint?: EModelEndpoint | string | null;
  modelOptions: Partial<t.OpenAIParameters>;
  addParams?: Record<string, unknown>;
  dropParams?: string[];
  defaultParams?: Record<string, unknown>;
  inferenceParameters?: Record<string, unknown>;
  useOpenRouter?: boolean;
  directEndpoint?: boolean;
  silent?: boolean;
  reasoningFormat?: ReasoningParameterFormat;
  promptCacheKeyEnabled?: boolean;
  promptCacheScope?: t.OpenAIPromptCacheScope;
  promptCacheRetention?: t.OpenAIPromptCacheRetention;
  azure?: false | t.AzureOptions;
}): Pick<t.LLMConfigResult, 'llmConfig' | 'tools'> & {
  azure?: t.AzureOptions;
} {
  /** Clean empty strings from model options (e.g., temperature: "" should be removed) */
  const cleanedModelOptions = removeNullishValues(
    _modelOptions,
    true,
  ) as Partial<t.OpenAIParameters>;

  const {
    reasoning_effort,
    reasoning_summary,
    reasoning_mode,
    reasoning_context,
    verbosity,
    web_search,
    promptCache,
    promptCacheTtl,
    frequency_penalty,
    presence_penalty,
    top_p,
    modelKwargs: _untrustedModelKwargs,
    ...modelOptions
  } = cleanedModelOptions as Partial<
    t.OpenAIParameters & {
      promptCache?: boolean;
      promptCacheTtl?: '5m' | '1h';
      modelKwargs?: unknown;
    }
  >;

  const llmConfig = Object.assign(
    {
      streaming,
      model: modelOptions.model ?? '',
    },
    modelOptions,
  ) as OpenAILLMConfig;

  if (top_p != null) {
    llmConfig.topP = top_p;
  }
  /**
   * Prompt caching is an administrator lever, so nothing about it may arrive through model
   * parameters.
   */
  stripPromptCacheControls(llmConfig as Record<string, unknown>);

  if (frequency_penalty != null) {
    llmConfig.frequencyPenalty = frequency_penalty;
  }
  if (presence_penalty != null) {
    llmConfig.presencePenalty = presence_penalty;
  }

  const modelKwargs: Record<string, unknown> = { ...inferenceParameters };
  delete modelKwargs.prompt_cache_options;
  let hasModelKwargs = Object.keys(modelKwargs).length > 0;
  let reasoningEffort = reasoning_effort;
  let reasoningSummary = reasoning_summary;
  let reasoningMode = reasoning_mode;
  let reasoningContext = reasoning_context;

  if (verbosity != null && verbosity !== '' && useOpenRouter) {
    llmConfig.verbosity = verbosity;
  } else if (verbosity != null && verbosity !== '') {
    modelKwargs.verbosity = verbosity;
    hasModelKwargs = true;
  }

  let enableWebSearch = web_search;
  let enablePromptCache = promptCache;
  let promptCacheTtlValue = promptCacheTtl;

  /** Apply defaultParams first - only if fields are undefined */
  if (defaultParams && typeof defaultParams === 'object') {
    for (const [key, value] of Object.entries(defaultParams)) {
      if (key === 'web_search') {
        if (enableWebSearch === undefined && typeof value === 'boolean') {
          enableWebSearch = value;
        }
        continue;
      }
      if (key === 'promptCache') {
        if (enablePromptCache === undefined && typeof value === 'boolean') {
          enablePromptCache = value;
        }
        continue;
      }
      if (key === 'promptCacheTtl') {
        if (promptCacheTtlValue === undefined && (value === '5m' || value === '1h')) {
          promptCacheTtlValue = value;
        }
        continue;
      }
      if (key === 'reasoning_effort') {
        if (!reasoningEffort && typeof value === 'string') {
          reasoningEffort = value as OpenAILLMConfig['reasoning_effort'];
        }
        continue;
      }
      if (key === 'reasoning_summary') {
        if (!reasoningSummary && typeof value === 'string') {
          reasoningSummary = value as OpenAILLMConfig['reasoning_summary'];
        }
        continue;
      }
      if (key === 'reasoning_mode') {
        if (!reasoningMode && typeof value === 'string') {
          reasoningMode = value as OpenAILLMConfig['reasoning_mode'];
        }
        continue;
      }
      if (key === 'reasoning_context') {
        if (!reasoningContext && typeof value === 'string') {
          reasoningContext = value as OpenAILLMConfig['reasoning_context'];
        }
        continue;
      }
      if (key === 'verbosity') {
        hasModelKwargs =
          applyVerbosityParam({
            value,
            override: false,
            llmConfig,
            modelKwargs,
            useOpenRouter,
          }) || hasModelKwargs;
        continue;
      }

      if (
        key === 'modelKwargs' &&
        value != null &&
        typeof value === 'object' &&
        !Array.isArray(value)
      ) {
        applyDefaultParams(modelKwargs, value as Record<string, unknown>);
        hasModelKwargs = true;
        continue;
      }
      if (key === 'seed' && inferenceParameters != null) {
        applyDefaultParams(modelKwargs, { [key]: value });
        hasModelKwargs = true;
        continue;
      }
      if (modelKwargs[key] !== undefined) {
        continue;
      }
      if (knownOpenAIParams.has(key)) {
        applyDefaultParams(llmConfig as Record<string, unknown>, { [key]: value });
      } else {
        /** Apply to modelKwargs if not a known param */
        if (modelKwargs[key] === undefined) {
          modelKwargs[key] = value;
          hasModelKwargs = true;
        }
      }
    }
  }

  /** Apply addParams - can override defaultParams */
  if (addParams && typeof addParams === 'object') {
    for (const [key, value] of Object.entries(addParams)) {
      if (key === 'web_search') {
        if (typeof value === 'boolean') {
          enableWebSearch = value;
        }
        continue;
      }
      if (key === 'promptCache') {
        if (typeof value === 'boolean') {
          enablePromptCache = value;
        }
        continue;
      }
      if (key === 'promptCacheTtl') {
        if (value === '5m' || value === '1h') {
          promptCacheTtlValue = value;
        }
        continue;
      }
      if (key === 'reasoning_effort') {
        if (typeof value === 'string' || value == null) {
          reasoningEffort = value as OpenAILLMConfig['reasoning_effort'];
        }
        continue;
      }
      if (key === 'reasoning_summary') {
        if (typeof value === 'string' || value == null) {
          reasoningSummary = value as OpenAILLMConfig['reasoning_summary'];
        }
        continue;
      }
      if (key === 'reasoning_mode') {
        if (typeof value === 'string' || value == null) {
          reasoningMode = value as OpenAILLMConfig['reasoning_mode'];
        }
        continue;
      }
      if (key === 'reasoning_context') {
        if (typeof value === 'string' || value == null) {
          reasoningContext = value as OpenAILLMConfig['reasoning_context'];
        }
        continue;
      }
      if (key === 'verbosity') {
        hasModelKwargs =
          applyVerbosityParam({
            value,
            override: true,
            llmConfig,
            modelKwargs,
            useOpenRouter,
          }) || hasModelKwargs;
        continue;
      }
      if (
        key === 'modelKwargs' &&
        value != null &&
        typeof value === 'object' &&
        !Array.isArray(value)
      ) {
        Object.assign(modelKwargs, value);
        hasModelKwargs = true;
        continue;
      }
      if (
        inferenceParameters != null &&
        Object.prototype.hasOwnProperty.call(inferenceParameters, key)
      ) {
        modelKwargs[key] = value;
        hasModelKwargs = true;
        continue;
      }
      if (key === 'seed' && inferenceParameters != null) {
        modelKwargs[key] = value;
        hasModelKwargs = true;
        continue;
      }
      if (knownOpenAIParams.has(key)) {
        delete modelKwargs[key];
        (llmConfig as Record<string, unknown>)[key] = value;
      } else {
        hasModelKwargs = true;
        modelKwargs[key] = value;
      }
    }
  }

  if (reasoningFormat === ReasoningParameterFormat.disabled) {
    removeReasoningPayload(llmConfig as Record<string, unknown>);
    removeReasoningPayload(modelKwargs);
  } else if (useOpenRouter) {
    /**
     * OpenRouter uses a `reasoning` object — `summary` is not supported.
     * ChatOpenRouter treats `reasoning` and `include_reasoning` as mutually exclusive:
     * `include_reasoning` is legacy compat that maps to `{ enabled: true }` only when
     * no `reasoning` object is present, so we intentionally omit it here.
     */
    hasModelKwargs =
      applyOpenRouterReasoningConfig({
        reasoningEffort,
        model: modelOptions.model,
        modelKwargs,
        llmConfig,
      }) || hasModelKwargs;
  }

  if (llmConfig.max_tokens != null) {
    llmConfig.maxTokens = llmConfig.max_tokens;
    delete llmConfig.max_tokens;
  }

  const tools: BindToolsInput[] = [];

  /** Check if web_search should be disabled via dropParams */
  if (dropParams && dropParams.includes('web_search')) {
    enableWebSearch = false;
  }
  if (dropParams && dropParams.includes('promptCache')) {
    enablePromptCache = false;
  }
  if (dropParams && dropParams.includes('promptCacheTtl')) {
    promptCacheTtlValue = undefined;
  }

  /**
   * Both GPT-5.6 and GPT-6 route by model, so a drop rule clearing a stored
   * effort must not also disable their routing. Only an explicit
   * `useResponsesApi` drop does that, and it also keeps web search from
   * switching the API.
   */
  const responsesApiExplicitlyOptedOut =
    dropParams != null && dropParams.includes('useResponsesApi');

  const cyber = isNativeCyberRequest({
    model: llmConfig.model,
    useOpenRouter,
    azure,
    endpoint,
    baseURL,
  });
  const firstPartyOpenAI =
    !useOpenRouter &&
    endpoint === EModelEndpoint.openAI &&
    (isGpt6Cyber(llmConfig.model) ? cyber : isCanonicalOpenAIBaseURL(baseURL));
  const firstPartyAzure =
    !useOpenRouter &&
    endpoint === EModelEndpoint.azureOpenAI &&
    isCanonicalAzureBaseURL(baseURL, azure);
  const firstPartyEndpoint = firstPartyOpenAI || firstPartyAzure;

  if (useOpenRouter && enableWebSearch) {
    /** OpenRouter expects web search as a plugins parameter */
    modelKwargs.plugins = [{ id: 'web' }];
    hasModelKwargs = true;
  } else if (
    enableWebSearch &&
    llmConfig.useResponsesApi !== false &&
    !responsesApiExplicitlyOptedOut &&
    !isExactChatCompletionsURL(directEndpoint, baseURL)
  ) {
    /**
     * OpenAI's `web_search` tool exists only in the Responses API, and the client
     * sends any request that carries it there. Web search turns that API on unless
     * Chat Completions was chosen: a saved or configured `false`, a
     * `useResponsesApi` drop, or a direct Chat Completions URL. The tool is then
     * left out, like a reasoning summary, so a Chat Completions-only gateway still
     * answers.
     */
    const previouslyUsingResponsesApi = llmConfig.useResponsesApi === true;
    llmConfig.useResponsesApi = true;
    tools.push({ type: 'web_search' });
    if (!silent && !previouslyUsingResponsesApi && !firstPartyEndpoint) {
      const safeEndpoint = (endpoint ?? 'unknown').replace(/[\r\n]/g, ' ');
      const safeModel = llmConfig.model?.replace(/[\r\n]/g, ' ');
      logger.info(
        `[getOpenAILLMConfig] Enabling web_search switched endpoint "${safeEndpoint}"` +
          `${safeModel ? ` (model: ${safeModel})` : ''} to the Responses API. ` +
          'To stay on Chat Completions, set useResponsesApi: false or add "useResponsesApi" to dropParams.',
      );
    }
  }
  if (useOpenRouter && enablePromptCache === true) {
    llmConfig.promptCache = true;
    /** Pass an explicit TTL when configured; otherwise the agents SDK defaults to 1h */
    if (promptCacheTtlValue != null) {
      llmConfig.promptCacheTtl = promptCacheTtlValue;
    }
  }

  /**
   * Default GPT-5.6 to the Responses API unless explicitly set: on OpenAI whatever
   * the reasoning effort, on Azure when an effort is sent. Reads `llmConfig.model`
   * (reflects `addParams` overrides). OpenRouter, custom gateways (non-canonical
   * base URL), and `reasoningFormat: 'disabled'` keep their existing Chat
   * Completions path.
   */
  /** xAI's own host honors the body `prompt_cache_key`; a proxy or gateway in front of it does not. */
  const firstPartyXAI =
    !useOpenRouter && providerFromBaseURL(baseURL ?? undefined) === ProviderId.xai;
  const promptCacheKeyHost = firstPartyEndpoint || firstPartyXAI;
  const firstPartyResponsesModel =
    (firstPartyEndpoint && prefersResponsesApiByModel(llmConfig.model)) || cyber;
  const sendsEffort =
    !!reasoningEffort &&
    reasoningEffort !== ReasoningEffort.none &&
    !dropParams?.includes('reasoning_effort');
  const azureNeedsResponses =
    firstPartyAzure && sendsEffort && canDefaultToAzureResponses(baseURL, azure);
  if (
    (firstPartyOpenAI || azureNeedsResponses) &&
    reasoningFormat !== ReasoningParameterFormat.disabled &&
    llmConfig.useResponsesApi == null &&
    !responsesApiExplicitlyOptedOut &&
    requiresResponsesApi(llmConfig.model)
  ) {
    llmConfig.useResponsesApi = true;
  }

  /**
   * Route GPT-6 to Responses before invocation, including unset effort, so tools
   * bound later cannot accidentally reach Chat Completions with default reasoning.
   * An exact Chat Completions URL stays on Chat Completions, since the request
   * reaches that URL whichever API is selected.
   */
  if (
    firstPartyResponsesModel &&
    llmConfig.useResponsesApi == null &&
    !responsesApiExplicitlyOptedOut
  ) {
    llmConfig.useResponsesApi = !isExactChatCompletionsURL(directEndpoint, baseURL);
  }

  /**
   * Declare the first-party surface for the agents SDK's model-specific request
   * constraints. Computed here, from the same checks the Responses default
   * above uses, so the decision lives in one place: OpenRouter and custom
   * gateways route through endpoints whose contract is not OpenAI's, and only
   * this layer can tell them apart.
   */
  if (firstPartyEndpoint) {
    llmConfig.firstPartyEndpoint = true;
  }

  /** Settle an administrator route drop before shaping API-specific fields.
   * The drop loop later removes the flag, but it must already govern effort. */
  if (responsesApiExplicitlyOptedOut) llmConfig.useResponsesApi = false;

  const tier = gpt6Tier(llmConfig.model);
  const solLunaRulesApply =
    firstPartyEndpoint && (tier === 'sol' || tier === 'terra' || tier === 'luna');
  const reasoningOnly = firstPartyEndpoint && alwaysReasons(llmConfig.model);
  /** An Azure deployment name does not identify its model, so its declared
   * efforts are evidence of taking one too. */
  const takesEffort = reasoningEfforts != null || takesReasoningEffort(llmConfig.model);

  /**
   * Prompt caching, first-party OpenAI and Azure (and, for the key alone, api.x.ai): a gateway or custom endpoint shares the
   * request shape but not the caching contract, so it keeps whatever it is configured with.
   *
   * `getOpenAILLMConfig` decides whether a synthesized key is allowed, not what it is: the key
   * hashes instructions and tool schemas assembled later, so `createRun` reads the marker and
   * writes `promptCacheKey`. Synthesis is opt-in (`promptCacheKey: true`) and withheld whenever an
   * administrator already settled the key, pinned through `addParams` (either spelling) or
   * removed through `dropParams`.
   */
  const promptCacheKeyPinned =
    typeof llmConfig.promptCacheKey === 'string' ||
    typeof modelKwargs.prompt_cache_key === 'string';
  const promptCacheKeyDropped = isPromptCacheLeverDropped(PROMPT_CACHE_KEY_LEVER, dropParams);
  /** Moved onto the constructor field so LangChain's own `promptCacheKey` write cannot erase it. */
  /** A whole-`modelKwargs` drop discards the raw controls too, so they are not promoted past it. */
  const kwargsDropped = dropParams?.includes('modelKwargs') === true;
  if (promptCacheKeyHost && !kwargsDropped && typeof modelKwargs.prompt_cache_key === 'string') {
    llmConfig.promptCacheKey = modelKwargs.prompt_cache_key;
    delete modelKwargs.prompt_cache_key;
  }
  /** A host-only control no request body accepts: a model group's own scope, lifted out of the kwargs. */
  const groupPromptCacheScope =
    typeof modelKwargs.promptCacheScope === 'string' ? modelKwargs.promptCacheScope : undefined;
  delete modelKwargs.promptCacheScope;
  if (
    promptCacheKeyHost &&
    promptCacheKeyEnabled === true &&
    !promptCacheKeyPinned &&
    !promptCacheKeyDropped
  ) {
    llmConfig.promptCacheKeyEnabled = true;
    if (
      (firstPartyAzure || (firstPartyOpenAI && usesNativeCacheHost(baseURL))) &&
      !directEndpoint &&
      llmConfig.useResponsesApi === true &&
      llmConfig.promptCacheExplicit !== true &&
      (modelKwargs.model == null || modelKwargs.model === llmConfig.model) &&
      !dropParams?.includes('promptCacheBreakpoint') &&
      !isPromptCacheLeverDropped(PROMPT_CACHE_EXPLICIT_LEVER, dropParams)
    ) {
      llmConfig.promptCacheBreakpointAllowed = true;
    }
    const scope = groupPromptCacheScope ?? promptCacheScope;
    if (scope != null) {
      llmConfig.promptCacheScope = scope as typeof promptCacheScope;
    }
  }
  /**
   * `dropParams: ['prompt_cache_retention']` is the spelling OpenAI's documentation uses; without
   * reading it here the constructor field would still be set and billed retention sent.
   */
  const promptCacheRetentionDropped = isPromptCacheLeverDropped(
    PROMPT_CACHE_RETENTION_LEVER,
    dropParams,
  );
  /**
   * The endpoint value is a default, not an override, and a raw `prompt_cache_retention` from
   * `addParams` moves onto the constructor field for the same reason the pinned key does.
   */
  if (
    firstPartyEndpoint &&
    !kwargsDropped &&
    typeof modelKwargs.prompt_cache_retention === 'string'
  ) {
    llmConfig.promptCacheRetention =
      modelKwargs.prompt_cache_retention as typeof llmConfig.promptCacheRetention;
    delete modelKwargs.prompt_cache_retention;
  }
  const retentionSuppliedByParams = llmConfig.promptCacheRetention != null;
  if (
    firstPartyEndpoint &&
    promptCacheRetention != null &&
    !promptCacheRetentionDropped &&
    !retentionSuppliedByParams
  ) {
    llmConfig.promptCacheRetention = promptCacheRetention;
  }
  if (promptCacheRetentionDropped) {
    delete llmConfig.promptCacheRetention;
    delete modelKwargs.prompt_cache_retention;
  }
  /**
   * Apply alias-aware drops after the generic cascade. On xAI, only the key is managed.
   */
  const finalizePromptCachePolicy = () => {
    if (!promptCacheKeyHost) {
      return;
    }
    for (const lever of PROMPT_CACHE_LEVERS) {
      if (!firstPartyEndpoint && lever !== PROMPT_CACHE_KEY_LEVER) {
        continue;
      }
      if (!isPromptCacheLeverDropped(lever, dropParams)) {
        continue;
      }
      delete (llmConfig as Record<string, unknown>)[lever.field];
      for (const name of lever.wire) {
        delete modelKwargs[name];
      }
    }
  };

  if (!useOpenRouter) {
    hasModelKwargs =
      applyReasoningConfig({
        endpoint,
        llmConfig,
        modelKwargs,
        reasoningFormat,
        reasoningEffort,
        reasoningSummary,
        reasoningMode,
        reasoningContext,
      }) || hasModelKwargs;
  }

  /** DeepSeek thinking-mode requires `reasoning_content` replay on tool turns (#13366). */
  const isDeepSeekModel =
    typeof modelOptions.model === 'string' &&
    /^deepseek(?:[-/]|$)/i.test(modelOptions.model.replace(/^~/, ''));
  if (isDeepSeekModel) {
    llmConfig.includeReasoningContent = true;
  }

  /**
   * Note: OpenAI reasoning models (o1/o3/gpt-5) do not support temperature and other sampling parameters
   * Exception: gpt-5-chat and versioned models like gpt-5.1 DO support these parameters
   */
  if (
    modelOptions.model &&
    /\b(o[13]|gpt-5)(?!\.|-chat)(?:-|$)/.test(modelOptions.model as string)
  ) {
    const reasoningExcludeParams = [
      'frequencyPenalty',
      'presencePenalty',
      'temperature',
      'topP',
      'logitBias',
      'n',
      'logprobs',
    ];

    const updatedDropParams = dropParams || [];
    const combinedDropParams = [...new Set([...updatedDropParams, ...reasoningExcludeParams])];

    combinedDropParams.forEach((param) => deleteConfigParam({ param, llmConfig, modelKwargs }));
  } else if (modelOptions.model && /gpt-4o.*search/.test(modelOptions.model as string)) {
    /**
     * Note: OpenAI Web Search models do not support any known parameters besides `max_tokens`
     */
    const searchExcludeParams = [
      'frequency_penalty',
      'presence_penalty',
      'reasoning',
      'reasoning_effort',
      'temperature',
      'top_p',
      'top_k',
      'stop',
      'logit_bias',
      'seed',
      'response_format',
      'n',
      'logprobs',
      'user',
    ];

    const updatedDropParams = dropParams || [];
    const combinedDropParams = [...new Set([...updatedDropParams, ...searchExcludeParams])];

    combinedDropParams.forEach((param) => deleteConfigParam({ param, llmConfig, modelKwargs }));
  } else if (dropParams && Array.isArray(dropParams)) {
    dropParams.forEach((param) => deleteConfigParam({ param, llmConfig, modelKwargs }));
  }

  /** Chat Completions never sends the flat `reasoning_effort` shaped above: the
   * client reads effort from `reasoning`, which Azure also ignores for a
   * deployment name without a model family, or from `modelKwargs`. The selected
   * effort therefore goes in `modelKwargs`, ahead of a configured
   * `reasoning.effort` as on the Responses API, which is aligned so the client
   * cannot send it instead. Models that take no effort reject the parameter and
   * never receive it. Runs after administrator drops, so dropping `reasoning`
   * also drops the effort it carried. */
  if (isOpenAIEndpoint(endpoint) && !useOpenRouter && llmConfig.useResponsesApi !== true) {
    const effort = llmConfig.reasoning_effort ?? llmConfig.reasoning?.effort;
    delete llmConfig.reasoning_effort;
    if (takesEffort && effort != null && effort !== '') {
      modelKwargs.reasoning_effort = effort;
      hasModelKwargs = true;
      if (llmConfig.reasoning != null) {
        llmConfig.reasoning = { ...llmConfig.reasoning, effort };
      }
    }
  }

  /** Normalize the final effective value in either API, regardless of whether
   * it came from saved settings, flat params, or a nested configured object.
   * Copy nested objects so administrator defaults are never mutated. */
  if (reasoningOnly) {
    applyReasoningOnlyConstraints(llmConfig.model, llmConfig as Record<string, unknown>);
    applyReasoningOnlyConstraints(llmConfig.model, modelKwargs);
  } else if (solLunaRulesApply) {
    if (llmConfig.reasoning?.effort === ReasoningEffort.minimal) {
      llmConfig.reasoning = { ...llmConfig.reasoning, effort: ReasoningEffort.low };
    }
    if (modelKwargs.reasoning_effort === ReasoningEffort.minimal) {
      modelKwargs.reasoning_effort = ReasoningEffort.low;
    }
  }

  /** Sol/Luna/Terra reject sampling controls when Responses uses reasoning. The
   * provider default is medium, so an unset effort is reasoning-enabled too.
   * Strip only the request copy; saved settings remain available when the user
   * switches models or explicitly selects `none`. Releases that always reason
   * reject these controls on both APIs and were handled above. */
  const solLunaResponsesReasoning =
    solLunaRulesApply &&
    llmConfig.useResponsesApi === true &&
    llmConfig.reasoning?.effort !== ReasoningEffort.none;
  /** Some models take sampling controls only at effort `none` and reject them
   * alongside any other effort the request sends, on either API. */
  const sentEffort =
    llmConfig.useResponsesApi === true ? llmConfig.reasoning?.effort : modelKwargs.reasoning_effort;
  const rejectsSampling =
    limitsSamplingToNoEffort(llmConfig.model, reasoningEfforts) &&
    sentEffort != null &&
    sentEffort !== ReasoningEffort.none;
  if ((!reasoningOnly && solLunaResponsesReasoning) || rejectsSampling) {
    for (const param of [
      'temperature',
      'topP',
      'top_p',
      'logprobs',
      'topLogprobs',
      'top_logprobs',
    ]) {
      deleteConfigParam({ param, llmConfig, modelKwargs });
    }
    for (const target of [llmConfig as Record<string, unknown>, modelKwargs]) {
      if (Array.isArray(target.include)) {
        target.include = target.include.filter((value) => value !== 'message.output_text.logprobs');
      }
    }
  }

  if (cyber) {
    if (
      requestIdentity != null &&
      dropParams?.some((key) =>
        ['modelKwargs', 'access_programs', 'safety_identifier'].includes(key),
      )
    ) {
      throw new Error('GPT-6 Cyber requires its access program and safety identifier.');
    }
    // No published effort enum: omit restored/user reasoning and leave the provider default.
    removeReasoningPayload(llmConfig as Record<string, unknown>);
    removeReasoningPayload(modelKwargs);
    if (modelKwargs.access_programs === undefined) {
      modelKwargs.access_programs = { cyber: 'daybreak_red' };
    }
    if (requestIdentity != null) {
      if (!requestIdentity.userId?.trim()) {
        throw new Error('GPT-6 Cyber requires an authenticated user.');
      }
      // Required identity is server-owned, never an administrator's shared literal or a request field.
      delete (llmConfig as Record<string, unknown>).safety_identifier;
      delete llmConfig.user;
      delete modelKwargs.user;
      modelKwargs.safety_identifier = createHash('sha256')
        .update(
          JSON.stringify([
            'librechat:gpt-6-cyber:v1',
            requestIdentity.tenantId ?? '',
            requestIdentity.userId,
          ]),
        )
        .digest('hex');
    }
    hasModelKwargs = true;
  }

  hasModelKwargs =
    applyResponsesVerbosity({
      llmConfig,
      modelKwargs,
      useOpenRouter,
    }) || hasModelKwargs;

  hasModelKwargs =
    applyResponsesTextFormat({ llmConfig, modelKwargs, dropParams }) || hasModelKwargs;

  if (
    llmConfig.model &&
    /\bgpt-[5-9](?:\.\d+)?\b/i.test(llmConfig.model) &&
    llmConfig.maxTokens != null
  ) {
    const paramName =
      llmConfig.useResponsesApi === true ? 'max_output_tokens' : 'max_completion_tokens';
    modelKwargs[paramName] = llmConfig.maxTokens;
    delete llmConfig.maxTokens;
    hasModelKwargs = true;
  }

  if (modelKwargs.prompt_cache_options !== undefined) {
    const options = openAICacheOptionsSchema.safeParse(modelKwargs.prompt_cache_options);
    const model = modelKwargs.model ?? llmConfig.model;
    if (
      !firstPartyOpenAI ||
      azure ||
      directEndpoint ||
      llmConfig.useResponsesApi !== true ||
      typeof model !== 'string' ||
      !supportsCacheLifetime(model, baseURL) ||
      !options.success
    ) {
      delete modelKwargs.prompt_cache_options;
    } else {
      modelKwargs.prompt_cache_options = options.data;
    }
  }

  if (
    hasModelKwargs &&
    Object.keys(modelKwargs).length > 0 &&
    !dropParams?.includes('modelKwargs')
  ) {
    llmConfig.modelKwargs = modelKwargs;
  }

  if (!azure) {
    finalizePromptCachePolicy();
    llmConfig.apiKey = apiKey;
    return { llmConfig, tools };
  }

  const useModelName = isEnabled(process.env.AZURE_USE_MODEL_AS_DEPLOYMENT_NAME);
  const model = llmConfig.model;
  const updatedAzure = { ...azure };
  updatedAzure.azureOpenAIApiDeploymentName = useModelName
    ? sanitizeModelName(llmConfig.model || '')
    : azure.azureOpenAIApiDeploymentName ||
      getAzureDeploymentName(baseURL, azure) ||
      (firstPartyResponsesModel || llmConfig.useResponsesApi ? model : undefined);
  finalizePromptCachePolicy();

  if (process.env.AZURE_OPENAI_DEFAULT_MODEL) {
    llmConfig.model = process.env.AZURE_OPENAI_DEFAULT_MODEL;
  }

  const constructAzureOpenAIBasePath = () => {
    if (baseURL) {
      updatedAzure.azureOpenAIBasePath = constructAzureChatBasePath(baseURL, updatedAzure);
      return;
    }
    const instanceBasePath = constructAzureInstanceBasePath(updatedAzure);
    if (instanceBasePath != null && updatedAzure.azureOpenAIBasePath == null) {
      updatedAzure.azureOpenAIBasePath = instanceBasePath;
    }
  };

  constructAzureOpenAIBasePath();
  Object.assign(llmConfig, updatedAzure);

  const constructAzureResponsesApi = () => {
    if (!llmConfig.useResponsesApi) {
      return;
    }

    delete llmConfig.azureOpenAIApiDeploymentName;
    delete llmConfig.azureOpenAIApiInstanceName;
    delete llmConfig.azureOpenAIApiVersion;
    delete llmConfig.azureOpenAIBasePath;
    delete llmConfig.azureOpenAIApiKey;
    llmConfig.apiKey = apiKey;
  };

  constructAzureResponsesApi();

  /** Keep Astra's identity for SDK constraints; only the wire model is a deployment alias. */
  if (firstPartyResponsesModel) {
    llmConfig.model = model;
    llmConfig.modelKwargs = {
      ...llmConfig.modelKwargs,
      model: updatedAzure.azureOpenAIApiDeploymentName,
    };
  } else {
    llmConfig.model = updatedAzure.azureOpenAIApiDeploymentName;
  }
  return { llmConfig, tools, azure: updatedAzure };
}

import { createHash } from 'node:crypto';
import type { AgentInputs } from '@librechat/agents';
import type * as t from '~/types';
import { canonicalize } from '~/utils/canonicalize';

/**
 * Bumped when the hashed payload's shape changes, so an upgraded deployment
 * stops colliding with keys written by the previous shape instead of pointing
 * two different prefixes at one cache entry.
 */
export const PROMPT_CACHE_KEY_VERSION = 4;

/**
 * Everything a projection needs that is not the value itself.
 */
interface PromptCacheProjectionContext {
  /**
   * What each tool definition this conversation discovered looked like before discovery
   * touched it, keyed by name.
   */
  readonly configuredToolState: t.PromptCacheConfiguredToolState | undefined;
  /** Whether the run binds the `call_tool` dispatcher (deferred definitions stay off the wire). */
  readonly toolDispatch: boolean;
}

type PromptCacheProjection = (value: unknown, context: PromptCacheProjectionContext) => unknown;

/**
 * Fields `createRun` writes for its own use and removes before the request is sent. Declared
 * once.
 */
export const PROMPT_CACHE_MARKER_FIELDS = [
  'promptCacheKeyEnabled',
  'promptCacheBreakpointAllowed',
  'promptCacheScope',
  'promptCacheScopeId',
  'promptCacheTenantId',
  'promptCacheStableInstructions',
  'promptCacheConfiguredToolState',
] as const;

/**
 * The request-body spellings of the same controls, which `modelKwargs` would
 * otherwise forward verbatim. Administrator levers in another alphabet.
 */
export const PROMPT_CACHE_WIRE_FIELDS = [
  'prompt_cache_key',
  'prompt_cache_retention',
  'prompt_cache_options',
  'prompt_cache_breakpoint',
] as const;

/**
 * Each prompt-cache lever under every name an operator can drop it by.
 */
export const PROMPT_CACHE_KEY_LEVER = {
  field: 'promptCacheKey',
  wire: ['prompt_cache_key'],
} as const;

export const PROMPT_CACHE_RETENTION_LEVER = {
  field: 'promptCacheRetention',
  wire: ['prompt_cache_retention'],
} as const;

export const PROMPT_CACHE_EXPLICIT_LEVER = {
  field: 'promptCacheExplicit',
  wire: ['prompt_cache_options', 'prompt_cache_breakpoint'],
} as const;

export const PROMPT_CACHE_LEVERS = [
  PROMPT_CACHE_KEY_LEVER,
  PROMPT_CACHE_RETENTION_LEVER,
  PROMPT_CACHE_EXPLICIT_LEVER,
] as const;

export type PromptCacheLever = (typeof PROMPT_CACHE_LEVERS)[number];

/**
 * Whether an operator dropped this lever, under either of its names.
 */
export function isPromptCacheLeverDropped(
  lever: PromptCacheLever,
  dropParams?: string[] | null,
): boolean {
  if (dropParams == null) {
    return false;
  }
  return dropParams.includes(lever.field) || lever.wire.some((name) => dropParams.includes(name));
}

/**
 * Everything prompt caching is configured with, which is an administrator's
 * decision alone: the markers above plus the three wire levers. Stripped from
 * author-owned model parameters before policy resolution.
 */
export const PROMPT_CACHE_ADMIN_FIELDS = [
  'promptCacheKey',
  'promptCacheRetention',
  'promptCacheExplicit',
  'promptCacheBreakpoint',
  ...PROMPT_CACHE_MARKER_FIELDS,
] as const;

/**
 * What one field of a finished agent input contributes to the cached prefix's identity.
 */
type PromptCacheDisposition =
  | { readonly role: 'identity'; readonly project?: PromptCacheProjection }
  | { readonly role: 'excluded'; readonly because: string };

const identity = (project?: PromptCacheProjection): PromptCacheDisposition => ({
  role: 'identity',
  ...(project != null ? { project } : {}),
});

const excluded = (because: string): PromptCacheDisposition => ({ role: 'excluded', because });

/**
 * Client options a request sends for reasons other than the prompt: sampling,
 * transport, credentials, and the host's own cache markers. Everything else on
 * the object shapes how the instruction and tool prefix is serialized, so it
 * reaches {@link clientOptionsIdentity}.
 *
 * Kept as an exclusion list rather than a selection, because per-request
 * transport data is the one thing that must never enter a cross-conversation
 * identity: `resolveConfigHeaders` resolves `${conversationId}` and per-user
 * token placeholders into `configuration.defaultHeaders`, so hashing the
 * transport would partition the cache per conversation and per turn.
 */
/**
 * One field, two spellings.
 */
function normalizeOptionKey(key: string): string {
  return key.replace(/_/g, '').toLowerCase();
}

function normalizedKeySet(keys: readonly string[]): ReadonlySet<string> {
  return new Set(keys.map(normalizeOptionKey));
}

const nonPrefixClientOptionNames: readonly string[] = [
  /** Credentials and transport. */
  'apiKey',
  'organization',
  'configuration',
  'clientConfig',
  'client',
  'streaming',
  'streamUsage',
  'usage',
  'timeout',
  'maxRetries',
  'callbacks',
  'callbackManager',
  'metadata',
  'tags',
  'cache',
  'verbose',
  'disableStreaming',
  '_lc_stream_delay',
  'streamSmoothing',
  /**
   * Sampling and budget parameters. They change what the model returns, never
   * the prefix it reads, and a user moving one of these sliders mid-project
   * must not retire the cached prefix.
   */
  'temperature',
  'topP',
  'top_p',
  'topLogprobs',
  'logprobs',
  'logitBias',
  'frequencyPenalty',
  'presencePenalty',
  'n',
  'seed',
  'stop',
  'stopSequences',
  /** Scheduling and cost, not prefix: `default`, `flex` and `priority` read one prompt. */
  'service_tier',
  'serviceTier',
  'maxTokens',
  'maxCompletionTokens',
  'max_tokens',
  'reasoning',
  'reasoning_effort',
  'verbosity',
  'includeReasoningContent',
  'include_reasoning',
  'reasoningKey',
  'user',
  /** Cache levers. The key cannot hash itself, and the rest only route it. */
  ...PROMPT_CACHE_ADMIN_FIELDS,
  'promptCache',
  'promptCacheTtl',
  /**
   * Azure credentials. `getOpenAILLMConfig` copies the resource key onto the
   * Chat Completions options, and rotating a key changes nothing the model
   * reads, the deployment below is what identifies the request.
   */
  'azureOpenAIApiKey',
  'azureOpenAIBasePath',
  'azureOpenAIEndpoint',
  'azureADTokenProvider',
  ...PROMPT_CACHE_WIRE_FIELDS,
  'firstPartyEndpoint',
  'useLegacyContent',
  'provider',
  'fallbacks',
  /** Streaming delivery, in both spellings. */
  'stream',
  'streamOptions',
  /** The Responses output cap, which a stored agent can set at the top level. */
  'maxOutputTokens',
  /**
   * Which of the bound tools the model may call this turn. The schemas it chooses among are
   * hashed above; the choice policy is not part of the prefix they form.
   */
  'toolChoice',
  'parallelToolCalls',
  'functionCall',
  /** Shortens names on the wire deterministically; the full names are hashed above. */
  'toolNameMaxLength',
];

const nonPrefixClientOptionKeys = normalizedKeySet(nonPrefixClientOptionNames);

/**
 * Reasoning and verbosity controls the SDK routes through `modelKwargs`.
 */
const nonPrefixModelKwargsKeys = normalizedKeySet([
  'verbosity',
  'reasoning',
  'reasoning_effort',
  'reasoning_summary',
  'reasoning_mode',
  'reasoning_context',
  'max_tokens',
  'max_completion_tokens',
  'max_output_tokens',
  /**
   * Sampling in its provider spelling: `knownOpenAIParams` carries only the
   * camelCase names, so these arrive here instead of on the options object.
   */
  'top_p',
  'frequency_penalty',
  'presence_penalty',
  'logit_bias',
  'top_logprobs',
  'stream_options',
  /** Derived from the authenticated user (GPT-6 Cyber), so a shared scope must not hash it. */
  'safety_identifier',
  /** And the cache levers themselves, which route the key without shaping it. */
  ...PROMPT_CACHE_WIRE_FIELDS,
  ...PROMPT_CACHE_ADMIN_FIELDS,
]);

/**
 * `applyResponsesVerbosity` moves verbosity onto `modelKwargs.text`, and a Responses agent
 * can supply the native shape on the top-level `text`, both carry the output schema and the
 * verbosity on one object.
 */
function responsesTextIdentity(value: unknown): unknown {
  if (value == null || typeof value !== 'object') {
    return safeIdentity(value);
  }
  const { verbosity: _verbosity, ...rest } = value as Record<string, unknown>;
  return safeIdentity(rest);
}

/**
 * An absent field, an empty string, an empty list and an empty object all describe the same
 * absent surface, and have to hash the same way.
 */
function isAbsentSurface(value: unknown): boolean {
  if (value == null) {
    return true;
  }
  if (typeof value === 'string') {
    return value.length === 0;
  }
  if (Array.isArray(value)) {
    return value.length === 0;
  }
  if (typeof value === 'object') {
    const prototype = Object.getPrototypeOf(value);
    /** Plain records, including the null-prototype ones the projections build. */
    if (prototype === Object.prototype || prototype === null) {
      return Object.keys(value).length === 0;
    }
  }
  return false;
}

function modelKwargsIdentity(value: unknown): unknown {
  if (value == null || typeof value !== 'object') {
    return safeIdentity(value);
  }
  const kwargs = value as Record<string, unknown>;
  const projected: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const key of Object.keys(kwargs)) {
    if (nonPrefixModelKwargsKeys.has(normalizeOptionKey(key))) {
      continue;
    }
    const value = key === 'text' ? responsesTextIdentity(kwargs[key]) : safeIdentity(kwargs[key]);
    if (isAbsentSurface(value)) {
      continue;
    }
    projected[key] = value;
  }
  return projected;
}

/**
 * Fields whose own shape decides what belongs in the identity: the request
 * kwargs and the Responses `text` object, which carry the output schema
 * alongside settings that do not reach the prefix.
 */
const clientOptionProjections: Record<string, ((value: unknown) => unknown) | undefined> = {
  modelKwargs: modelKwargsIdentity,
  text: responsesTextIdentity,
};

/**
 * The finalized wire identity of one request's prefix.
 */
function clientOptionsIdentity(value: unknown): unknown {
  if (isAbsentSurface(value) || typeof value !== 'object') {
    return null;
  }
  const options = value as Partial<t.OAIClientOptions> & {
    modelKwargs?: { model?: unknown };
    [key: string]: unknown;
  };
  const projected: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const key of Object.keys(options)) {
    if (nonPrefixClientOptionKeys.has(normalizeOptionKey(key))) {
      continue;
    }
    const projectedValue =
      clientOptionProjections[key]?.(options[key]) ?? safeIdentity(options[key]);
    if (isAbsentSurface(projectedValue)) {
      continue;
    }
    projected[key] = projectedValue;
  }
  projected.model =
    typeof options.modelKwargs?.model === 'string' ? options.modelKwargs.model : options.model;
  /**
   * Two states, not three: `false` and absent both select Chat Completions, so
   * an agent that spells the default out must reuse the entry of one that does
   * not.
   */
  projected.useResponsesApi = options.useResponsesApi === true ? 'responses' : 'chat-completions';
  return projected;
}

/**
 * Projects a value onto something stable to hash.
 */
/**
 * A work budget, not a depth limit.
 */
const RUNTIME_SHAPE_NODE_BUDGET = 5000;

/**
 * A recursion bound, kept separate from the work budget because it guards a different
 * failure.
 */
const RUNTIME_SHAPE_MAX_DEPTH = 64;

/**
 * The whole declared definition of a Zod schema, not a list of the fields that seemed to
 * matter.
 */
/**
 * Two Zod thunks hold what the JSON schema the model is shown carries: a default's value and
 * a lazy schema's target. Their results are what the identity hashes.
 */
const SERIALIZED_THUNKS: Record<string, string> = { defaultValue: 'default', getter: 'lazy' };

function serializedThunk(key: string, entry: unknown): unknown {
  const label = Object.prototype.hasOwnProperty.call(SERIALIZED_THUNKS, key)
    ? SERIALIZED_THUNKS[key]
    : undefined;
  if (label == null || typeof entry !== 'function') {
    return entry;
  }
  try {
    return { [label]: (entry as () => unknown)() };
  } catch {
    return entry;
  }
}

function runtimeSchemaShape(
  value: unknown,
  seen: Set<object>,
  budget: { left: number } = { left: RUNTIME_SHAPE_NODE_BUDGET },
  depth = 0,
): unknown {
  if (typeof value === 'function') {
    return '[fn]';
  }
  if (value == null || typeof value !== 'object') {
    return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
      ? value
      : null;
  }
  /**
   * A regular expression carries everything it means on two non-enumerable properties, so the
   * generic branch below would read no own keys and file every pattern under one empty
   * identity, while the schema the model is shown spells the pattern out.
   */
  if (value instanceof RegExp) {
    return { source: value.source, flags: value.flags };
  }
  if (seen.has(value)) {
    return '[cycle]';
  }
  if (budget.left <= 0 || depth >= RUNTIME_SHAPE_MAX_DEPTH) {
    return '[truncated]';
  }
  budget.left -= 1;
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((entry) => runtimeSchemaShape(entry, seen, budget, depth + 1));
    }
    const node = value as { _def?: unknown; shape?: unknown };
    const walk = (entry: unknown): unknown => runtimeSchemaShape(entry, seen, budget, depth + 1);
    const entries = (source: unknown): unknown =>
      source != null && typeof source === 'object' && !Array.isArray(source)
        ? Object.keys(source as Record<string, unknown>)
            .sort()
            .map((key) => [
              key,
              walk(serializedThunk(key, (source as Record<string, unknown>)[key])),
            ])
        : walk(source);
    /**
     * `shape` is a getter on a Zod object and its keys are the schema the
     * model reads, so it is taken from the instance rather than from `_def`,
     * where it hides behind a thunk.
     */
    const shape = typeof node.shape === 'object' && node.shape != null ? node.shape : undefined;
    return {
      ...(node._def != null ? { def: entries(node._def) } : {}),
      ...(shape != null ? { shape: entries(shape) } : {}),
      ...(node._def == null && shape == null ? { value: entries(value) } : {}),
    };
  } finally {
    seen.delete(value);
  }
}

function runtimeToolIdentity(value: object): unknown {
  const candidate = value as { name?: unknown; description?: unknown; schema?: unknown };
  return {
    name: typeof candidate.name === 'string' ? candidate.name : null,
    ...(typeof candidate.description === 'string' ? { description: candidate.description } : {}),
    ...(candidate.schema != null
      ? { schema: runtimeSchemaShape(candidate.schema, new Set()) }
      : {}),
  };
}

/**
 * A Zod schema keeps an object's fields behind its `shape` thunk, which `canonicalize` drops
 * like any function, so an acyclic schema canonicalizes without throwing and without its
 * fields.
 */
function hasRuntimeSchema(value: object): boolean {
  const schema = (value as { schema?: unknown }).schema;
  return schema != null && typeof schema === 'object' && '_def' in schema;
}

function safeIdentity(value: unknown): unknown {
  if (value == null || typeof value !== 'object') {
    return typeof value === 'function' ? null : value;
  }
  if (hasRuntimeSchema(value)) {
    return runtimeToolIdentity(value);
  }
  try {
    return canonicalize(value);
  } catch {
    return runtimeToolIdentity(value);
  }
}

function toolsIdentity(value: unknown): unknown {
  return Array.isArray(value) ? value.map(safeIdentity) : safeIdentity(value);
}

function withoutDisabled(tool: unknown): unknown {
  if (
    tool == null ||
    typeof tool !== 'object' ||
    !Object.prototype.hasOwnProperty.call(tool, 'disabled')
  ) {
    return tool;
  }
  const { disabled: _disabled, ...rest } = tool as Record<string, unknown>;
  return rest;
}

/**
 * The definitions the agent is configured to send, which is a narrower set than the ones the
 * request carries.
 */
function toolDefinitionsIdentity(value: unknown, context: PromptCacheProjectionContext): unknown {
  if (!Array.isArray(value)) {
    return toolsIdentity(value);
  }
  const state = context.configuredToolState;
  const identities: unknown[] = [];
  for (const tool of value) {
    const record =
      tool != null && typeof tool === 'object' ? (tool as Record<string, unknown>) : null;
    if (context.toolDispatch && record?.defer_loading === true) {
      continue;
    }
    const name = record?.name;
    const configured =
      state != null && typeof name === 'string' && Object.prototype.hasOwnProperty.call(state, name)
        ? state[name]
        : undefined;
    if (configured == null) {
      identities.push(safeIdentity(withoutDisabled(tool)));
      continue;
    }
    if (configured.appended === true) {
      continue;
    }
    /**
     * Configured, and still hashed.
     */
    const restored: Record<string, unknown> = {
      ...(withoutDisabled(tool) as Record<string, unknown>),
    };
    if (configured.deferLoading === undefined) {
      delete restored.defer_loading;
    } else {
      restored.defer_loading = configured.deferLoading;
    }
    identities.push(safeIdentity(restored));
  }
  return identities;
}

/**
 * Two states, not three: `false` and absent bind no dispatcher, while `true` and an options
 * object (`{}` or `{ canDispatch }`) all bind the same `call_tool` schema.
 */
function toolDispatchIdentity(value: unknown): unknown {
  return value != null && value !== false ? true : undefined;
}

/**
 * Projects the delegation tool the SDK generates from an agent's subagent entries.
 */
function subagentConfigsIdentity(value: unknown): unknown {
  if (!Array.isArray(value)) {
    return safeIdentity(value);
  }
  return value.map((entry) => {
    const config = entry as { name?: unknown; description?: unknown; type?: unknown };
    return {
      name: typeof config.name === 'string' ? `subagent:${config.name}` : null,
      description: typeof config.description === 'string' ? config.description : null,
      subagentType: typeof config.type === 'string' ? config.type : null,
    };
  });
}

/**
 * Every field of a finished `AgentInputs`, declared either as part of the prompt identity or
 * excluded with the reason it cannot change the prefix.
 */
const agentInputDispositions: Record<keyof AgentInputs, PromptCacheDisposition> = {
  /** The stable system prefix, and the wire shape it is serialized into. */
  instructions: identity(),
  clientOptions: identity(clientOptionsIdentity),
  /** Every surface the model is offered a tool from. */
  tools: identity(toolsIdentity),
  toolDefinitions: identity(toolDefinitionsIdentity),
  toolDispatch: identity(toolDispatchIdentity),
  graphTools: identity(toolsIdentity),
  subagentConfigs: identity(subagentConfigsIdentity),
  /** The SDK puts an agent's name in the handoff context the model reads. */
  name: identity(),

  additional_instructions: excluded(
    'The dynamic system tail: the author\u2019s configured text joined with shared run context, memory, file context and dynamic tool instructions, rebuilt every turn. Hashing the joined string would partition the cache per conversation, which is where reuse is wanted; the configured half and an isolated child\u2019s always-apply skill bodies are hashed through the promptCacheStableInstructions marker instead.',
  ),
  discoveredTools: excluded(
    'Tool names this conversation already discovered through tool_search. The key names the agent as configured, not one turn\u2019s deferred-tool binding; hashing per-conversation discovery would give every chat its own entry.',
  ),
  toolRegistry: excluded(
    'The tool-search corpus. Only toolDefinitions reach the model binding, and a deferred entry stays off the prefix until discovery, which is per conversation.',
  ),
  toolMap: excluded('Executor wiring for direct tools; the bound surface is the arrays above.'),
  agentId: excluded(
    'Host identifier, never sent. Two agents whose prefix is byte-identical should share one entry.',
  ),
  provider: excluded('Selects the client. The wire model above carries routing identity.'),
  endpoint: excluded('Host routing label, not part of any request body.'),
  codeSessionKey: excluded('Partitions code-session ids and file refs, not the prompt.'),
  maxSubagentDepth: excluded(
    'Seeds the nesting countdown; the host sets one constant whenever subagentConfigs exist, and the advertised delegation tool comes from those entries.',
  ),
  maxContextTokens: excluded('Context budget. Governs history, never the prefix.'),
  maxToolResultChars: excluded('Truncates tool results, which are conversation content.'),
  toolSchemaTokens: excluded('Precomputed token count of schemas already hashed above.'),
  summarizationEnabled: excluded('Whether a separate summarization request may run.'),
  summarizeOnly: excluded(
    'Turns this run into a summarization pass; the summary request carries its own key.',
  ),
  summarizationConfig: excluded(
    'Configuration of that separate request, including its own client options.',
  ),
  compactionSemanticIndex: excluded('Per-run guidance about the messages being compacted.'),
  initialSummary: excluded('Cross-run summary injected into the dynamic tail; per conversation.'),
  contextPruningConfig: excluded('Prunes history; no effect on the prefix.'),
  initialSessions: excluded('Tool-session state the child starts with.'),
  useLegacyContent: excluded('Formats message content blocks, which are conversation, not prefix.'),
  reasoningKey: excluded('Names the field reasoning is parsed back out of.'),
  toolEnd: excluded('Ends the run after a tool call; execution control.'),
  streamBuffer: excluded('Stream chunking.'),
  langfuse: excluded('Tracing.'),
  conversation_instructions: excluded(
    'Conversation-dated context (the resolved temporal instructions): the same for one conversation and different for the next, so hashing it would give every chat its own entry. The template is hashed through the promptCacheStableInstructions marker instead.',
  ),
  providerReasoningReplay: excluded(
    'Replays signed reasoning from history, which is conversation.',
  ),
  createModel: excluded(
    'Function that supplies the model in place of the client this key is built for; not request content.',
  ),
  toolNameAliases: excluded(
    'Shorter tool names read back from the response. The request carries only the full names.',
  ),
  keepArtifacts: excluded('Repeats pictures in the history; no effect on the prefix.'),
  vision: excluded('Replaces images in the history with a text marker; no effect on the prefix.'),
};

/**
 * Everything about a request's prefix that is not on the input itself.
 */
export interface PromptCacheIdentityContext {
  /**
   * Outgoing handoff edges, which the SDK turns into model-facing `lc_transfer_to_*` tools.
   */
  handoffEdges?: readonly unknown[];
}

/**
 * Deterministic `prompt_cache_key` for requests that share a stable prefix.
 */
export function buildPromptCacheKey(
  input: AgentInputs,
  context: PromptCacheIdentityContext = {},
): string {
  const markers = input.clientOptions as Partial<t.OAIClientOptions> | undefined;
  const projection: PromptCacheProjectionContext = {
    configuredToolState: markers?.promptCacheConfiguredToolState,
    toolDispatch: input.toolDispatch != null && input.toolDispatch !== false,
  };
  const payload: Record<string, unknown> = Object.assign(Object.create(null), {
    version: PROMPT_CACHE_KEY_VERSION,
    handoffEdges: (context.handoffEdges ?? []).map(safeIdentity),
  }) as Record<string, unknown>;
  const fields = input as unknown as Record<string, unknown>;
  for (const key of Object.keys(fields)) {
    const disposition = (agentInputDispositions as Record<string, PromptCacheDisposition>)[key];
    if (disposition?.role === 'excluded') {
      continue;
    }
    const value = fields[key];
    const hasProjection = disposition?.role === 'identity' && disposition.project != null;
    if (!hasProjection && isAbsentSurface(value)) {
      continue;
    }
    const projected = hasProjection ? disposition.project(value, projection) : safeIdentity(value);
    if (isAbsentSurface(projected)) {
      continue;
    }
    payload[key] = projected;
  }
  const options = markers;
  /**
   * Hashed with the prefix rather than appended to the key, so the user id an
   * operator sees in OpenAI's cache accounting stays opaque. `shared` opts the
   * whole deployment into one entry per prefix.
   */
  payload.scopeId =
    options?.promptCacheScope === 'shared' ? null : (options?.promptCacheScopeId ?? null);
  /** A shared key still never crosses tenants. */
  payload.tenantId = options?.promptCacheTenantId ?? null;
  /**
   * Stable instruction sources the host appends to the volatile tail, an isolated child's
   * always-apply skill bodies, captured where they are known to be stable, because by
   * finalization they are indistinguishable from memory and file context in the same string.
   */
  payload.stableInstructions = options?.promptCacheStableInstructions ?? null;

  const digest = createHash('sha256')
    .update(JSON.stringify(canonicalize(payload)))
    .digest('base64url');
  return `librechat:${PROMPT_CACHE_KEY_VERSION}:${digest}`;
}

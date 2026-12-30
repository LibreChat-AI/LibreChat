import { logger, getKeyId, tenantStorage } from '@librechat/data-schemas';
import {
  Providers,
  ContentTypes,
  FetchTokenConfig,
  normalizeEndpointName,
  inputTokensIncludesCache,
  reconcileContextUsageFromEvent,
} from 'librechat-data-provider';
import type {
  TEndpoint,
  TCustomConfig,
  TResponseUsage,
  TTokenUsageEvent,
  TContextUsageEvent,
  TTransactionsConfig,
  TMessageContentParts,
} from 'librechat-data-provider';
import type { SubagentUsageEvent as AgentsSubagentUsageEvent } from '@librechat/agents';
import type { AppConfig } from '@librechat/data-schemas';
import type {
  StructuredTokenUsage,
  BulkWriteDeps,
  PreparedEntry,
  TxMetadata,
  TokenUsage,
  PricingFns,
} from './transactions';
import type { CollectedMetadataEntry } from './activityLabels/host';
import type { UsageMetadata } from '~/stream/interfaces/IJobStore';
import type { BalanceHold } from '~/middleware/checkBalance';
import type { EndpointTokenConfig } from '~/types/tokens';
import type { PdfImageLimitFile } from '~/types/stream';
import {
  getTokenConfigKey,
  toBillingTokenConfig,
  toFreeTokenConfig,
} from '~/endpoints/custom/initialize';
import {
  prepareStructuredTokenSpend,
  bulkWriteTransactions,
  prepareTokenSpend,
} from './transactions';
import { collectDetachedSubagentUsage } from './subagentTaskContext';
import { mapCollectedMetadataToUsage } from './activityLabels/host';
import Tokenizer, { type EncodingName } from '~/utils/tokenizer';
import { getProviderConfig } from '~/endpoints/config/providers';
import { getSafeErrorMetadata } from '~/utils/errors';
import { countRetainedToolTokens } from './client';
import { getWithheldCredential } from './withheld';

type SpendTokensFn = (txData: TxMetadata, tokenUsage: TokenUsage) => Promise<unknown>;
type SpendStructuredTokensFn = (
  txData: TxMetadata,
  tokenUsage: StructuredTokenUsage,
) => Promise<unknown>;

/**
 * Cache-creation (write) tokens across provider shapes: langchain's
 * `input_token_details.cache_creation`, Anthropic's `cache_creation_input_tokens`,
 * and OpenAI GPT-5.6+'s `cache_write_tokens` (nested or top-level). Kept in one
 * place so the completion-token and billing splits never diverge.
 */
function getCacheCreationTokens(usage: UsageMetadata): number {
  return (
    Number(usage.input_token_details?.cache_creation) ||
    Number(usage.input_token_details?.cache_write_tokens) ||
    Number(usage.cache_creation_input_tokens) ||
    Number(usage.cache_write_tokens) ||
    0
  );
}

/** The 1-hour share of the cache writes, never more than the writes themselves */
function getCacheCreation1hTokens(usage: UsageMetadata, cacheCreation: number): number {
  return Math.min(
    Math.max(Number(usage.input_token_details?.cache_creation_1h) || 0, 0),
    cacheCreation,
  );
}

interface RawProviderUsage {
  /** Anthropic (direct and Vertex) */
  cache_creation?: {
    ephemeral_5m_input_tokens?: unknown;
    ephemeral_1h_input_tokens?: unknown;
  } | null;
  /** OpenAI Responses */
  input_tokens_details?: {
    cache_write_tokens_details?: { ttl_12h_tokens?: unknown } | null;
  } | null;
  /** OpenAI Chat Completions and compatible endpoints */
  prompt_tokens_details?: { cache_write_tokens?: unknown; cached_tokens?: unknown } | null;
  total_tokens?: unknown;
  /** DeepSeek, and hosts that relay only its own count of prompt tokens served from the cache */
  prompt_cache_hit_tokens?: unknown;
  /** Bedrock Converse */
  cacheDetails?: ReadonlyArray<{ ttl?: string; inputTokens?: unknown } | null> | null;
}

interface ModelEndOutput {
  usage_metadata?: UsageMetadata;
  response_metadata?: {
    model_provider?: string;
    initial_prompt_token_count?: number;
    usage?: RawProviderUsage | null;
    /** Bedrock's streamed `metadata` event */
    metadata?: { usage?: RawProviderUsage | null } | null;
  } | null;
}

function getOneHourCacheWrites(usage?: RawProviderUsage | null): number {
  const anthropic = Number(usage?.cache_creation?.ephemeral_1h_input_tokens);
  if (anthropic > 0) {
    return anthropic;
  }
  if (!Array.isArray(usage?.cacheDetails)) {
    return 0;
  }
  let total = 0;
  for (const detail of usage.cacheDetails) {
    if (detail?.ttl === '1h') {
      total += Number(detail.inputTokens) || 0;
    }
  }
  return total;
}

/** Initial prompt size for context tracking after a multi-segment response.
 * Aggregate usage remains untouched for billing and output reconciliation. */
export function getModelEndContextInputTokens(output?: ModelEndOutput | null): number | undefined {
  const input = output?.response_metadata?.initial_prompt_token_count;
  if (typeof input !== 'number' || !Number.isFinite(input)) {
    return undefined;
  }
  const normalized = Math.min(Number.MAX_SAFE_INTEGER, Math.floor(input));
  return normalized > 0 ? normalized : undefined;
}

export interface ModelEndUsageEvent extends Omit<TTokenUsageEvent, 'usage_type'> {
  usage_type?: UsageMetadata['usage_type'];
  agentId?: string;
}

/**
 * Builds the per-call usage payload emitted on `on_chat_model_end`. Normalizes
 * Anthropic/Bedrock top-level and OpenAI GPT-5.6 `cache_write_tokens` fields
 * into `input_token_details` so emitted and persisted cost matches billing,
 * and attaches `context_input_tokens` from `initial_prompt_token_count` for
 * continued responses without altering aggregate counts.
 */
export function buildModelEndUsageEvent({
  usage,
  output,
  runId,
  seq,
}: {
  usage: UsageMetadata;
  output?: ModelEndOutput | null;
  runId?: string;
  seq: number;
}): ModelEndUsageEvent {
  const cache_creation =
    usage.input_token_details?.cache_creation ??
    usage.input_token_details?.cache_write_tokens ??
    usage.cache_creation_input_tokens ??
    usage.cache_write_tokens;
  const cache_read = usage.input_token_details?.cache_read ?? usage.cache_read_input_tokens;
  const context_input_tokens = getModelEndContextInputTokens(output);

  return {
    input_tokens: usage.input_tokens,
    output_tokens: usage.output_tokens,
    total_tokens: usage.total_tokens,
    ...(context_input_tokens != null && { context_input_tokens }),
    input_token_details:
      cache_creation != null || cache_read != null
        ? {
            cache_creation,
            cache_creation_1h: usage.input_token_details?.cache_creation_1h,
            cache_creation_12h: usage.input_token_details?.cache_creation_12h,
            cache_read,
          }
        : undefined,
    model: usage.model,
    provider: usage.provider,
    usage_type: usage.usage_type,
    /** Producing agent for per-endpoint pricing; consumed by the emit
     *  cost resolver and not included in the emitted/persisted payload. */
    agentId: usage.agentId,
    runId,
    /** Per-run sequence so identical payloads from distinct calls
     *  stay distinguishable during resume dedupe */
    seq,
  };
}

/**
 * Usage of one finished model call. Providers split cache writes by TTL only in
 * their raw usage (Anthropic's `cache_creation.ephemeral_1h_input_tokens`, Bedrock's
 * `cacheDetails`), which the agents SDK keeps on `response_metadata` but leaves out
 * of `usage_metadata`. OpenAI Responses keeps its 12-hour share in
 * `input_tokens_details.cache_write_tokens_details.ttl_12h_tokens`. These shares
 * are subsets of aggregate writes, not additional tokens.
 *
 * Chat Completions streams normalized by `@langchain/openai` before 1.5.9 lose
 * `prompt_tokens_details.cache_write_tokens` the same way, so when the SDK
 * reported no writes the aggregate is read back from the raw usage. DeepSeek hosts
 * that send only `prompt_cache_hit_tokens` lose their reads the same way, and
 * the miss share is what remains of `input_tokens`. xAI streams raw usage on its
 * finish chunk, which the SDK merges into `usage_metadata` a second time: reads are
 * recovered from `prompt_tokens_details.cached_tokens` when absent, and the doubled
 * `total_tokens` is reset to the provider's own total.
 */
export function getModelEndUsage(output?: ModelEndOutput | null): UsageMetadata | undefined {
  const usage = output?.usage_metadata;
  if (!usage) {
    return undefined;
  }
  const metadata = output?.response_metadata;
  const oneHour =
    getOneHourCacheWrites(metadata?.usage) || getOneHourCacheWrites(metadata?.metadata?.usage);
  const twelveHour = Number(
    metadata?.usage?.input_tokens_details?.cache_write_tokens_details?.ttl_12h_tokens,
  );
  const reported = getCacheCreationTokens(usage);
  const raw = Number(metadata?.usage?.prompt_tokens_details?.cache_write_tokens);
  const recovered = reported === 0 && raw > 0 ? raw : 0;
  const hits = metadata?.usage?.prompt_cache_hit_tokens;
  const cached = metadata?.usage?.prompt_tokens_details?.cached_tokens;
  const rawReads = isCount(hits) ? hits : cached;
  const reads =
    usage.input_token_details?.cache_read == null && isCount(rawReads)
      ? Number(rawReads)
      : undefined;
  const rawTotal = metadata?.usage?.total_tokens;
  const sum = (Number(usage.input_tokens) || 0) + (Number(usage.output_tokens) || 0);
  const doubled = isCount(rawTotal) && rawTotal === sum && Number(usage.total_tokens) > sum;
  if (!(oneHour > 0) && !(twelveHour > 0) && recovered === 0 && reads === undefined && !doubled) {
    return usage;
  }
  const writes = reported + recovered;
  return {
    ...usage,
    ...(doubled && { total_tokens: sum }),
    input_token_details: {
      ...usage.input_token_details,
      ...(reads !== undefined && { cache_read: reads }),
      ...(recovered > 0 && { cache_creation: recovered }),
      ...(oneHour > 0 && { cache_creation_1h: Math.min(oneHour, writes) }),
      ...(twelveHour > 0 && { cache_creation_12h: Math.min(twelveHour, writes) }),
    },
  };
}

interface CollectorMessage extends ModelEndOutput {
  response_metadata?: ModelEndOutput['response_metadata'] & CollectedMetadataEntry;
}

interface CollectorOutput {
  generations?: ReadonlyArray<
    ReadonlyArray<{ text?: string; message?: CollectorMessage } | undefined> | undefined
  >;
}

/**
 * Collects the usage of each model call a side run makes (title generation), normalized
 * like a response's model-end usage so cache counts are kept. A provider that reports no
 * `usage_metadata` falls back to its raw response metadata. `provider` is stamped on every
 * entry because splitting cache from input tokens depends on it.
 */
export function createUsageCollector(provider?: string): {
  collected: UsageMetadata[];
  handleLLMEnd: (output: CollectorOutput) => void;
} {
  const collected: UsageMetadata[] = [];
  const handleLLMEnd = (output: CollectorOutput): void => {
    const generations = output.generations ?? [];
    const message = generations[generations.length - 1]?.[0]?.message;
    const usage =
      getModelEndUsage(message) ??
      (message?.response_metadata != null
        ? mapCollectedMetadataToUsage([message.response_metadata], provider)[0]
        : undefined);
    if (usage != null) {
      collected.push(provider != null ? { ...usage, provider } : usage);
    }
  };
  return { collected, handleLLMEnd };
}

/**
 * Resolves `completionTokens` for billing, repairing providers whose
 * `usage_metadata.output_tokens` undercounts.
 *
 * The documented `UsageMetadata` contract (`@langchain/core`) is
 * `total_tokens === input_tokens + output_tokens`. Compliant providers
 * (OpenAI, Anthropic, Google API via agents' `CustomChatGoogleGenerativeAI`)
 * include any reasoning/thinking tokens inside `output_tokens` already,
 * so the invariant holds and this function is a no-op for them.
 *
 * **Vertex AI undercount (issue #13006):** `@langchain/google-common`'s streaming
 * path emits `output_tokens = candidatesTokenCount` and drops `thoughtsTokenCount`,
 * so `total - input > output`. The gap is recovered as `total - input`.
 *
 * **Bedrock cache inflation:** additive providers keep cache tokens
 * separate from `input_tokens`, making
 * `total = input + output + cache_read + cache_creation`. Without adjustment
 * the Vertex recovery fires on every cached step and returns
 * `output + cache_read + cache_creation` instead of `output`, inflating
 * completion counts by orders of magnitude. The fix subtracts the cache
 * adjustment before the gap test — but only for additive providers; subset
 * providers (Anthropic, Google, OpenAI, …) already include cache inside
 * `input_tokens` so their `cacheAdjustment` is zero and the Vertex recovery
 * is unaffected.
 */
function resolveCompletionTokens(usage: UsageMetadata): number {
  const output = Number(usage.output_tokens) || 0;
  const total = Number(usage.total_tokens) || 0;
  const input = Number(usage.input_tokens) || 0;

  // For additive providers (Bedrock), cache tokens are separate
  // from input_tokens and are included in total_tokens, widening the gap
  // independently of any missing thinking tokens. Subtract them so the gap
  // check only fires when output_tokens genuinely undercounts (Vertex case).
  // Subset providers fold cache into input_tokens, so their adjustment is 0.
  const cacheRead =
    Number(usage.input_token_details?.cache_read) || Number(usage.cache_read_input_tokens) || 0;
  const cacheCreation = getCacheCreationTokens(usage);
  const cacheAdjustment = inputTokensIncludesCache(usage.provider) ? 0 : cacheRead + cacheCreation;

  if (total > input + output + cacheAdjustment) {
    return total - input - cacheAdjustment;
  }
  return output;
}

/** Gemini leaves `cachedContentTokenCount` out on a miss, so its usage reports zero reads by omission. */
const OMITS_CACHE_MISS: ReadonlySet<string> = new Set([Providers.GOOGLE, Providers.VERTEXAI]);

const isCount = (value: unknown): boolean => typeof value === 'number' && Number.isFinite(value);

interface SplitUsage {
  /** Non-cached input portion — what gets billed at the standard input rate */
  inputOnly: number;
  cacheCreation: number;
  /** Subset of `cacheCreation` written to the 1-hour cache */
  cacheCreation1h: number;
  /** Subset of `cacheCreation` written to the 12-hour cache */
  cacheCreation12h: number;
  cacheRead: number;
  /** The provider reported cache counts, zero included; an absent field is unknown, not a miss */
  cacheReported: boolean;
  /** Total prompt tokens including cached portion */
  totalInput: number;
  /** Output tokens for billing (includes reasoning when omitted from `output_tokens`) */
  completion: number;
}

export interface CollectedUsageTotals {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cacheReadTokens: number;
  reasoningTokens: number;
}

export interface CollectedUsageBreakdown {
  total: CollectedUsageTotals;
  primary: CollectedUsageTotals;
  subagent: CollectedUsageTotals;
}

function splitUsage(usage: UsageMetadata): SplitUsage {
  const cacheCreation = getCacheCreationTokens(usage);
  const cacheCreation1h = getCacheCreation1hTokens(usage, cacheCreation);
  const cacheCreation12h = Math.min(
    Math.max(Number(usage.input_token_details?.cache_creation_12h) || 0, 0),
    cacheCreation - cacheCreation1h,
  );
  const cacheRead =
    Number(usage.input_token_details?.cache_read) || Number(usage.cache_read_input_tokens) || 0;
  const rawInput = Number(usage.input_tokens) || 0;
  const completion = resolveCompletionTokens(usage);
  const details = usage.input_token_details;
  const cacheReported =
    cacheCreation > 0 ||
    cacheRead > 0 ||
    OMITS_CACHE_MISS.has(usage.provider ?? '') ||
    [
      details?.cache_read,
      details?.cache_creation,
      details?.cache_write_tokens,
      usage.cache_read_input_tokens,
      usage.cache_creation_input_tokens,
      usage.cache_write_tokens,
    ].some(isCount);
  if (inputTokensIncludesCache(usage.provider)) {
    return {
      inputOnly: Math.max(0, rawInput - cacheCreation - cacheRead),
      cacheCreation,
      cacheCreation1h,
      cacheCreation12h,
      cacheRead,
      cacheReported,
      totalInput: rawInput,
      completion,
    };
  }
  return {
    inputOnly: rawInput,
    cacheCreation,
    cacheCreation1h,
    cacheCreation12h,
    cacheRead,
    cacheReported,
    totalInput: rawInput + cacheCreation + cacheRead,
    completion,
  };
}

function emptyCollectedUsageTotals(): CollectedUsageTotals {
  return {
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    cacheReadTokens: 0,
    reasoningTokens: 0,
  };
}

/**
 * Normalizes every billed model call before folding it into API response totals.
 * The same provider-aware split used by billing keeps additive cache tokens and
 * repaired provider output counts consistent without coupling billing to one
 * external wire format.
 */
export function aggregateCollectedUsage(
  collectedUsage: ReadonlyArray<UsageMetadata | null | undefined>,
): CollectedUsageBreakdown {
  const primary = emptyCollectedUsageTotals();
  const subagent = emptyCollectedUsageTotals();

  for (const usage of collectedUsage) {
    if (usage == null) {
      continue;
    }
    const { totalInput, cacheRead, completion } = splitUsage(usage);
    const bucket = usage.usage_type === 'subagent' ? subagent : primary;
    const reasoningTokens =
      Number(
        usage.output_token_details?.reasoning ?? usage.output_token_details?.reasoning_tokens,
      ) || 0;
    bucket.inputTokens += totalInput;
    bucket.outputTokens += completion;
    bucket.totalTokens += totalInput + completion;
    bucket.cacheReadTokens += cacheRead;
    bucket.reasoningTokens += reasoningTokens;
  }

  return {
    total: {
      inputTokens: primary.inputTokens + subagent.inputTokens,
      outputTokens: primary.outputTokens + subagent.outputTokens,
      totalTokens: primary.totalTokens + subagent.totalTokens,
      cacheReadTokens: primary.cacheReadTokens + subagent.cacheReadTokens,
      reasoningTokens: primary.reasoningTokens + subagent.reasoningTokens,
    },
    primary,
    subagent,
  };
}

export interface RecordUsageDeps {
  spendTokens: SpendTokensFn;
  spendStructuredTokens: SpendStructuredTokensFn;
  pricing?: PricingFns;
  bulkWriteOps?: BulkWriteDeps;
  isPrincipalActive?: (userId: string) => Promise<boolean>;
}

/**
 * Authoritative USD cost of one model call. Reuses the exact billing
 * functions (`prepareTokenSpend`/`prepareStructuredTokenSpend` → `getMultiplier`
 * with `inputTokenCount` for premium tiers) so the figure emitted to the
 * client matches what is charged against balance — the client must not
 * re-derive pricing from base rates. `tokenValue` is credits (USD × 1e6).
 */
export function computeUsageCostUSD(
  usage: UsageMetadata,
  pricing: PricingFns,
  endpointTokenConfig?: EndpointTokenConfig,
): number {
  const {
    inputOnly,
    cacheCreation,
    cacheCreation1h,
    cacheCreation12h,
    cacheRead,
    cacheReported,
    completion,
  } = splitUsage(usage);
  /** user/context/conversationId only populate the transaction doc, which is
   *  discarded here — only `tokenValue` (credits) is summed */
  const txData: TxMetadata = {
    user: '',
    context: 'message',
    conversationId: '',
    model: usage.model,
    endpointTokenConfig,
  };
  const entries = cacheReported
    ? prepareStructuredTokenSpend(
        txData,
        {
          promptTokens: {
            input: inputOnly,
            write: cacheCreation,
            ...(cacheCreation1h > 0 && { write1h: cacheCreation1h }),
            ...(cacheCreation12h > 0 && { write12h: cacheCreation12h }),
            read: cacheRead,
          },
          completionTokens: completion,
        },
        pricing,
      )
    : prepareTokenSpend(txData, { promptTokens: inputOnly, completionTokens: completion }, pricing);
  const credits = entries.reduce((sum, entry) => sum + Math.abs(entry.tokenValue), 0);
  return credits / 1e6;
}

/**
 * Aggregates the per-model-call `on_token_usage` payloads emitted for one
 * response into a single rollup, persisted on `responseMessage.metadata.usage`.
 *
 * Each event is normalized into display units with the SAME logic the live
 * client uses (`splitUsage`: input excludes cache, output is repaired) BEFORE
 * summing, so the rollup reproduces the live branch/total usage exactly even
 * when a turn mixes providers (e.g. a summarization or subagent call on a
 * different provider than the primary). `cost` is the additive sum of the
 * authoritative per-event cost, included only when at least one event carried
 * it (i.e. `interface.contextCost` was on).
 */
export function aggregateEmittedUsage(
  events: ReadonlyArray<TTokenUsageEvent>,
): TResponseUsage | null {
  if (events.length === 0) {
    return null;
  }
  let input = 0;
  let output = 0;
  let cacheWrite = 0;
  let cacheRead = 0;
  let cost = 0;
  /** Persist cost only with COMPLETE coverage — every call priced. A partial
   *  sum (e.g. one call's `computeUsageCostUSD` threw and emitted without cost)
   *  would read back as authoritative and under-report; omitting it makes the
   *  client treat coverage as unknown and hide the cost, matching the live fold.
   *  Naturally false when `contextCost` is off (no event carries cost). */
  let allHaveCost = true;
  for (const event of events) {
    const units = normalizeEventUnits(event);
    input += units.input;
    output += units.output;
    cacheWrite += units.cacheWrite;
    cacheRead += units.cacheRead;
    if (event.cost != null) {
      cost += event.cost;
    } else {
      allHaveCost = false;
    }
  }
  const rollup: TResponseUsage = { input, output, cacheWrite, cacheRead };
  if (allHaveCost) {
    rollup.cost = cost;
  }
  return rollup;
}

/**
 * Per-event display-unit normalization, mirroring the client's
 * `normalizeUsageUnits` EXACTLY — including the magnitude fallback when
 * `provider` is absent — so a reloaded rollup matches what the live client
 * folded. This is deliberately distinct from billing `splitUsage`, which treats
 * a missing provider as additive (no magnitude fallback); the divergence only
 * surfaces for provider-less cached events (e.g. some OpenAI-compatible/custom
 * payloads), where the client subtracts cache from input but `splitUsage`
 * would not. Keep in sync with `normalizeUsageUnits` in client/src/utils/tokens.ts.
 */
function normalizeEventUnits(event: TTokenUsageEvent): {
  input: number;
  output: number;
  cacheWrite: number;
  cacheRead: number;
} {
  const rawInput = event.input_tokens ?? 0;
  const rawOutput = event.output_tokens ?? 0;
  const total = event.total_tokens ?? 0;
  const cacheWrite = event.input_token_details?.cache_creation ?? 0;
  const cacheRead = event.input_token_details?.cache_read ?? 0;
  const includesCache =
    event.provider != null
      ? inputTokensIncludesCache(event.provider)
      : cacheWrite + cacheRead <= rawInput;
  const cacheAdjustment = includesCache ? 0 : cacheRead + cacheWrite;
  const output =
    total > rawInput + rawOutput + cacheAdjustment ? total - rawInput - cacheAdjustment : rawOutput;
  return {
    input: includesCache ? Math.max(0, rawInput - cacheRead - cacheWrite) : rawInput,
    output,
    cacheWrite,
    cacheRead,
  };
}

/** The final primary (non-tagged) model call belonging to the snapshot's run —
 *  the call the latest pre-invoke snapshot precedes. Filtering by `runId` prevents
 *  a parallel run's later usage from being attributed to this snapshot; untagged
 *  events (older lib / resume) match any run for back-compat. */
function finalPrimaryCall(
  events: ReadonlyArray<TTokenUsageEvent>,
  runId?: string,
): TTokenUsageEvent | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (event.usage_type != null) {
      continue;
    }
    if (runId != null && event.runId != null && event.runId !== runId) {
      continue;
    }
    return event;
  }
  return undefined;
}

const finiteNonNegativeInteger = (value: unknown): number | undefined => {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return undefined;
  }
  return Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.floor(value)));
};

/**
 * Sanitizes persisted per-tool counts and drops zero entries. Null-prototype
 * records keep tool names as data keys; the cap bounds each result-message share.
 */
const normalizePersistedTokenRecord = (
  value: unknown,
  maxTotal?: number,
): Record<string, number> | undefined => {
  if (value == null || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  const normalized: Record<string, number> = Object.create(null);
  let remaining = maxTotal;
  let found = false;
  for (const [name, rawCount] of Object.entries(value)) {
    const count = finiteNonNegativeInteger(rawCount);
    if (count == null) {
      continue;
    }
    const bounded = remaining == null ? count : Math.min(count, remaining);
    if (bounded === 0) {
      continue;
    }
    normalized[name] = bounded;
    found = true;
    if (remaining != null) {
      remaining -= bounded;
    }
  }
  return found ? normalized : undefined;
};

/**
 * The counted tool results a save path attaches to its snapshot, or `undefined`
 * when there are none to attach.
 *
 * Only a turn that stopped at the tool-call limit retains any: it keeps the
 * results of the tools its final call requested, and the snapshot describing that
 * call precedes them with no further call to produce a new one. Every other
 * ending leaves nothing behind — a turn that finishes normally ends on model
 * text, and a turn whose tools ran gets another call, hence another snapshot.
 * A result that cannot be counted exactly withdraws the whole figure rather than
 * contributing a guess (see `countRetainedToolTokens`).
 *
 * `countExact` is the run's own exact counter. It defaults to the shared
 * tokenizer for the given encoding — the same one the SDK counted the snapshot
 * with, which is the point — and is a parameter so a caller (or a test) can
 * supply its own without reaching into module state. `maxCountChars` is the
 * deployment's ceiling on that work (`endpoints.agents.maxRetainedToolCountChars`).
 */
export function resolveRetainedToolTokens({
  stoppedAtToolLimit,
  contentParts,
  priorToolCallIds,
  encoding,
  maxCountChars,
  countExact = (text: string) => Tokenizer.countExactTokens(text, encoding),
}: {
  stoppedAtToolLimit: boolean;
  contentParts: ReadonlyArray<unknown> | null | undefined;
  priorToolCallIds: ReadonlySet<string> | null | undefined;
  encoding: EncodingName;
  maxCountChars?: number;
  countExact?: (text: string) => number | undefined;
}): number | undefined {
  if (!stoppedAtToolLimit) {
    return undefined;
  }
  return countRetainedToolTokens({
    contentParts,
    priorToolCallIds,
    countExact,
    maxCountChars,
    isClaude: encoding === 'claude',
  });
}

/**
 * Projects the latest live context snapshot into the blob persisted on
 * `responseMessage.metadata.contextUsage`. Reconciles the calibrated estimate to
 * the final call's ACTUAL prompt tokens (the SDK multiplier over-inflates
 * `messageTokens`, badly so when a provider injects server-side content like web
 * search), so a reloaded turn shows the real context — not a several×-too-high
 * number. Sanitizes malformed optional token fields, bounds each result-message
 * share by the parent total, and records the final call's output as
 * `completedOutputTokens` so rehydration adds the same post-snapshot delta the
 * live gauge did. The client re-anchors the blob to the response message id on
 * load.
 *
 * `retainedToolTokens` is the second post-snapshot delta: the counted tool
 * results a turn that stopped at the tool-call limit keeps beyond its last
 * snapshot (see `countRetainedToolTokens`). It stays a separate field rather than
 * being folded into `breakdown.messageTokens`, which is provider-reconciled — a
 * locally counted figure added there would silently become part of the exact
 * accounting. Zero and malformed values are dropped, so a normal turn carries
 * nothing new.
 */
export function buildPersistedContextUsage(
  snapshot: TContextUsageEvent,
  usageEvents: ReadonlyArray<TTokenUsageEvent> = [],
  options: { retainedToolTokens?: number } = {},
): TContextUsageEvent {
  const finalCall = finalPrimaryCall(usageEvents, snapshot.runId);
  const reconciled = finalCall ? reconcileContextUsageFromEvent(snapshot, finalCall) : snapshot;
  const { breakdown } = reconciled;
  const messageTokens = finiteNonNegativeInteger(breakdown.messageTokens) ?? 0;
  const toolTokenCounts = normalizePersistedTokenRecord(breakdown.toolTokenCounts);
  const rawToolMessageTokens = finiteNonNegativeInteger(breakdown.toolMessageTokens);
  const toolMessageTokens =
    rawToolMessageTokens == null ? undefined : Math.min(rawToolMessageTokens, messageTokens);
  const toolMessageTokenCounts =
    toolMessageTokens != null
      ? normalizePersistedTokenRecord(breakdown.toolMessageTokenCounts, toolMessageTokens)
      : undefined;
  const persistedBreakdown = { ...breakdown, messageTokens };
  if (toolTokenCounts == null) {
    delete persistedBreakdown.toolTokenCounts;
  } else {
    persistedBreakdown.toolTokenCounts = toolTokenCounts;
  }
  if (toolMessageTokens == null) {
    delete persistedBreakdown.toolMessageTokens;
    delete persistedBreakdown.toolMessageTokenCounts;
  } else {
    persistedBreakdown.toolMessageTokens = toolMessageTokens;
    if (toolMessageTokenCounts == null) {
      delete persistedBreakdown.toolMessageTokenCounts;
    } else {
      persistedBreakdown.toolMessageTokenCounts = toolMessageTokenCounts;
    }
  }
  const retainedToolTokens = finiteNonNegativeInteger(options.retainedToolTokens);
  return {
    ...reconciled,
    breakdown: persistedBreakdown,
    ...(retainedToolTokens != null && retainedToolTokens > 0 && { retainedToolTokens }),
  };
}

/**
 * Sum of this response's output tokens already folded into a later snapshot's
 * pre-invoke baseline that the response message's `tokenCount` ALSO carries — the
 * overlap `computeSummaryUsedTokens` subtracts from the marker so the live-path
 * client estimate (`summaryBaseline + responseTokenCount`) doesn't double-count:
 *  - earlier tool-loop PRIMARY calls: a multi-call turn's first output sits in the
 *    kept-message context of the next call's snapshot AND in `tokenCount`.
 *  - the SUMMARIZATION call's generated summary: it sits in the snapshot baseline
 *    as `summaryTokens` AND in `tokenCount` (`recordCollectedUsage` folds
 *    summarization completion into the reported output total; subagent/sequential
 *    are kept out of that total, so they are excluded here too).
 *
 * Both are matched by `runId` and bounded by `beforeIndex` to the calls that
 * preceded the snapshot. The summarize detour inherits the graph run id
 * (`traceConfig` spreads `config.metadata.run_id`), so it shares the snapshot's
 * `runId`; a parallel sibling run's summary carries a DIFFERENT `runId` and must
 * NOT be subtracted (its summary lives in the sibling's baseline, not this one).
 * Untagged events (older lib / resume) match any run for back-compat.
 *
 * Only the live path (which builds `tokenCount` via `recordCollectedUsage`) calls
 * this; the abort path subtracts nothing — see {@link buildAbortedResponseMetadata}.
 */
export function priorRunOutputTokens(
  events: ReadonlyArray<TTokenUsageEvent>,
  beforeIndex: number,
  runId?: string,
): number {
  let total = 0;
  const end = Math.min(beforeIndex, events.length);
  for (let i = 0; i < end; i++) {
    const event = events[i];
    if (event.usage_type != null && event.usage_type !== 'summarization') {
      continue;
    }
    if (runId != null && event.runId != null && event.runId !== runId) {
      continue;
    }
    total += normalizeEventUnits(event).output;
  }
  return total;
}

/**
 * Pre-invoke compacted context size for a summarized turn (instructions +
 * summary + kept messages), or `undefined` when the turn did not summarize.
 * Persisted as the lightweight `summaryUsedTokens` marker so the client estimate
 * fallback caps the discarded pre-summary history instead of re-summing it (the
 * gauge otherwise reads 100% in perpetuity after a compaction). Pre-invoke, so
 * it carries none of the `completedOutputTokens` ambiguity that keeps the full
 * snapshot off some save paths. `summaryTokens` is a SEPARATE breakdown field, so
 * the non-`remainingContextTokens` fallback adds it explicitly.
 *
 * `priorOutputTokens` (this response's earlier tool-loop outputs, see
 * {@link priorRunOutputTokens}) is subtracted: those tokens are inside the
 * baseline's kept messages AND in the response message's `tokenCount` the client
 * adds on top, so leaving them in the marker double-counts them on a tool-loop
 * summarized turn. Single-call turns pass 0 and are unaffected.
 */
export function computeSummaryUsedTokens(
  snapshot: TContextUsageEvent | null | undefined,
  priorOutputTokens = 0,
): number | undefined {
  const summaryTokens = snapshot?.breakdown?.summaryTokens ?? 0;
  if (!snapshot || summaryTokens <= 0) {
    return undefined;
  }
  const maxTokens = snapshot.contextBudget ?? snapshot.breakdown.maxContextTokens ?? 0;
  const baseUsed =
    snapshot.remainingContextTokens != null
      ? maxTokens - snapshot.remainingContextTokens
      : (snapshot.effectiveInstructionTokens ?? snapshot.breakdown.instructionTokens ?? 0) +
        summaryTokens +
        (snapshot.breakdown.messageTokens ?? 0);
  const adjusted = baseUsed - Math.max(0, priorOutputTokens);
  return adjusted > 0 ? Math.round(adjusted) : undefined;
}

function parseUsageEvents(value?: string | null): TTokenUsageEvent[] {
  if (typeof value !== 'string' || value.length === 0) {
    return [];
  }
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? (parsed as TTokenUsageEvent[]) : [];
  } catch {
    return [];
  }
}

/**
 * Builds the response `metadata` for a STOPPED generation from the job's
 * persisted emitted usage, so a stopped reply keeps its accurate cost rollup on
 * reload (finding: stopped responses otherwise lose cost). Shared by every abort
 * save path (agents abort route + legacy abort middleware).
 *
 * Deliberately omits the full `contextUsage`: unlike the live path, the abort
 * path can't tell whether the FINAL call (the one the latest snapshot precedes)
 * emitted usage — the job stores only the latest snapshot, not the snapshot
 * count. If the final call emitted none, `completedOutputTokens` would reuse an
 * earlier call's output the snapshot already counts → reload over-reports. So a
 * stopped response falls back to the per-message gauge estimate on reload.
 *
 * It DOES persist the `summaryUsedTokens` marker when the stopped turn had
 * summarized: that marker is pre-invoke (no `completedOutputTokens` ambiguity),
 * and without it the fallback estimate re-sums the history the compaction
 * discarded — leaving a stopped summarized turn pinned at 100%. Unlike the live
 * path, the abort `tokenCount` comes from `countTokens(text)` (abortMiddleware) or
 * is absent (agents abort route) — it does NOT fold in the summarization or
 * earlier-call output the way `recordCollectedUsage` does. So the marker subtracts
 * NOTHING: the full pre-invoke baseline is correct, and the client adds only the
 * partial answer text on top (no overlap to cancel).
 */
type AbortedResponseMetadata = {
  usage?: TResponseUsage;
  summaryUsedTokens?: number;
  pdfImageLimit?: PdfImageLimitFile[];
};

export function buildAbortedResponseMetadata(
  job:
    | {
        tokenUsage?: string | null;
        contextUsage?: string | null;
        pdfImageLimit?: PdfImageLimitFile[] | null;
      }
    | null
    | undefined,
): AbortedResponseMetadata | undefined {
  const events = parseUsageEvents(job?.tokenUsage);
  const usage = aggregateEmittedUsage(events);

  let snapshot: TContextUsageEvent | null = null;
  if (typeof job?.contextUsage === 'string' && job.contextUsage.length > 0) {
    try {
      snapshot = JSON.parse(job.contextUsage) as TContextUsageEvent;
    } catch {
      snapshot = null;
    }
  }
  /** Subtract nothing: the abort `tokenCount` (countTokens(text) or absent) does
   *  not fold in summarization/earlier-call output, so the full baseline is the
   *  marker and the client's partial-text addition has no overlap to cancel. */
  const summaryUsedTokens = computeSummaryUsedTokens(snapshot);

  const metadata: AbortedResponseMetadata = {};
  if (usage) {
    metadata.usage = usage;
  }
  if (summaryUsedTokens != null) {
    metadata.summaryUsedTokens = summaryUsedTokens;
  }
  if (Array.isArray(job?.pdfImageLimit) && job.pdfImageLimit.length > 0) {
    metadata.pdfImageLimit = job.pdfImageLimit;
  }
  return Object.keys(metadata).length > 0 ? metadata : undefined;
}

export interface AgentTokenContextLike {
  endpoint?: string;
  endpointTokenConfig?: EndpointTokenConfig;
  fileEncodingAgent?: {
    provider?: string;
  };
}

export interface ResolvedSummarizationTokenConfig {
  /** Normalized canonical endpoint name (matches `getProviderConfig` alias resolution). */
  endpoint: string;
  /** Normalized SDK provider name (`openAI`, `anthropic`, etc.) used by `run.ts` to decide client reuse. */
  sdkProvider: string;
  /** Whether `summarization.provider` resolved to a custom endpoint configuration. */
  isCustom: boolean;
  /** Whether `summarization.parameters` overrides `baseURL`, preventing client reuse on a custom agent. */
  hasBaseURLOverride: boolean;
  /** Resolved billing token config (`undefined` means built-in pricing). */
  endpointTokenConfig?: EndpointTokenConfig;
}

function hasSummarizationBaseURLOverride(parameters: unknown): boolean {
  if (parameters == null || typeof parameters !== 'object' || Array.isArray(parameters)) {
    return false;
  }
  const params = parameters as Record<string, unknown>;
  if (typeof params.baseURL === 'string' && params.baseURL.trim().length > 0) {
    return true;
  }
  const config = params.configuration;
  return (
    config != null &&
    typeof config === 'object' &&
    !Array.isArray(config) &&
    'baseURL' in (config as Record<string, unknown>)
  );
}

function resolveCanonicalEndpoint(
  rawEndpoint: string | null | undefined,
  appConfig?: AppConfig,
):
  | { canonical: string; sdkProvider: string; customEndpointConfig?: Partial<TEndpoint> }
  | undefined {
  if (typeof rawEndpoint !== 'string' || rawEndpoint.trim() === '') {
    return undefined;
  }
  try {
    const { overrideProvider, customEndpointConfig } = getProviderConfig({
      provider: rawEndpoint,
      appConfig,
    });
    if (customEndpointConfig) {
      return {
        canonical: normalizeEndpointName(customEndpointConfig.name || rawEndpoint),
        sdkProvider: overrideProvider,
        customEndpointConfig,
      };
    }
    return {
      canonical: normalizeEndpointName(overrideProvider),
      sdkProvider: overrideProvider,
    };
  } catch {
    return {
      canonical: normalizeEndpointName(rawEndpoint),
      sdkProvider: rawEndpoint,
    };
  }
}

function resolveCustomBillingConfigSync(
  customConfig: Partial<TEndpoint>,
  cachedConfig?: EndpointTokenConfig,
): EndpointTokenConfig | undefined {
  const baseConfig =
    customConfig.tokenConfig != null
      ? toBillingTokenConfig(customConfig.tokenConfig as Record<string, Record<string, number>>)
      : cachedConfig;
  if (customConfig.freeOfCharge === true) {
    return toFreeTokenConfig(baseConfig);
  }
  return baseConfig;
}

export interface TokenConfigStore {
  get: (key: string) => Promise<unknown>;
}

/**
 * Resolves the billing token config for `appConfig.summarization.provider`
 * using the same alias resolution as execution (`getProviderConfig`) and the
 * same scoped cache lookup (`getTokenConfigKey`) used by `initializeCustom`
 * when the endpoint relies on fetched pricing.
 */
export async function resolveSummarizationEndpointTokenConfig({
  appConfig,
  userId,
  tenantId,
  tokenConfigStore,
}: {
  appConfig?: AppConfig;
  userId?: string;
  tenantId?: string | null;
  tokenConfigStore?: TokenConfigStore;
}): Promise<ResolvedSummarizationTokenConfig | undefined> {
  const rawProvider = appConfig?.summarization?.provider;
  const resolved = resolveCanonicalEndpoint(rawProvider, appConfig);
  if (!resolved) {
    return undefined;
  }
  const { canonical, sdkProvider, customEndpointConfig } = resolved;
  const hasBaseURLOverride = hasSummarizationBaseURLOverride(appConfig?.summarization?.parameters);
  if (!customEndpointConfig) {
    return {
      endpoint: canonical,
      sdkProvider,
      isCustom: false,
      hasBaseURLOverride,
      endpointTokenConfig: undefined,
    };
  }
  let cachedConfig: EndpointTokenConfig | undefined;
  const endpointName = customEndpointConfig.name || rawProvider!;
  if (
    customEndpointConfig.tokenConfig == null &&
    tokenConfigStore != null &&
    FetchTokenConfig[endpointName.toLowerCase() as keyof typeof FetchTokenConfig]
  ) {
    const normalizedName = normalizeEndpointName(endpointName);
    const tokenKey = getTokenConfigKey(
      customEndpointConfig,
      normalizedName,
      userId ?? '',
      tenantId,
    );
    cachedConfig = ((await tokenConfigStore.get(tokenKey)) as EndpointTokenConfig) || undefined;
    if (!cachedConfig && rawProvider != null) {
      const aliasName = normalizeEndpointName(rawProvider);
      if (aliasName !== normalizedName) {
        const aliasKey = getTokenConfigKey(customEndpointConfig, aliasName, userId ?? '', tenantId);
        cachedConfig = ((await tokenConfigStore.get(aliasKey)) as EndpointTokenConfig) || undefined;
      }
    }
  }
  return {
    endpoint: canonical,
    sdkProvider,
    isCustom: true,
    hasBaseURLOverride,
    endpointTokenConfig: resolveCustomBillingConfigSync(customEndpointConfig, cachedConfig),
  };
}

/**
 * Prepares per-request token-config resolution in TypeScript so CJS controllers
 * remain wiring-only. Resolves any cross-provider summarization endpoint pricing
 * (including cached fetched rates) once per request and returns a synchronous
 * resolver that reads live `byAgentId` / `agentToolContexts` entries.
 */
export async function createAgentTokenConfigResolver({
  agentToolContexts,
  byAgentId,
  fallback,
  appConfig,
  primaryEndpoint,
  userId,
  tenantId,
  tokenConfigStore,
}: {
  agentToolContexts?: Map<string, AgentTokenContextLike | undefined>;
  byAgentId?: Map<string, EndpointTokenConfig | undefined>;
  fallback?: EndpointTokenConfig;
  appConfig?: AppConfig;
  primaryEndpoint?: string | null;
  userId?: string;
  tenantId?: string | null;
  tokenConfigStore?: TokenConfigStore;
}): Promise<{
  resolveEndpointTokenConfig: (
    usage?: Pick<UsageMetadata, 'agentId' | 'usage_type'> | null,
  ) => EndpointTokenConfig | undefined;
}> {
  const summarizationTokenConfig = await resolveSummarizationEndpointTokenConfig({
    appConfig,
    userId,
    tenantId,
    tokenConfigStore,
  });
  return {
    resolveEndpointTokenConfig: (usage) =>
      resolveAgentTokenConfig({
        agentId: usage?.agentId,
        byAgentId,
        agentToolContexts,
        fallback,
        usageType: usage?.usage_type,
        appConfig,
        primaryEndpoint,
        summarizationTokenConfig,
      }),
  };
}

/**
 * Resolves the endpoint token config for a usage item by its producing agent.
 * Multi-endpoint graphs tag each call with `agentId`; that agent's resolved
 * config is authoritative, including `undefined`, which means "no configured
 * rates, use built-in pricing" (e.g. a non-custom agent in a custom-primary
 * graph). Only an untagged or unknown agent falls back to `fallback` (the
 * primary config), so single-endpoint graphs are unchanged. `byAgentId` or
 * `agentToolContexts` holds an entry for every known agent so `has`
 * distinguishes "known, no rates" from "unknown".
 *
 * When `usageType === 'summarization'` and `appConfig.summarization.provider`
 * targets a different endpoint than the producing agent, resolves that
 * summarization provider's own token config instead of inheriting the agent's
 * (so a `freeOfCharge: true` agent with a paid summarization provider bills
 * summarization at the summarization provider's rates, and vice versa).
 */
export function resolveAgentTokenConfig({
  agentId,
  byAgentId,
  agentToolContexts,
  fallback,
  usageType,
  appConfig,
  primaryEndpoint,
  summarizationTokenConfig,
  resolver,
  usage,
}: {
  agentId?: string | null;
  byAgentId?: Map<string, EndpointTokenConfig | undefined>;
  agentToolContexts?: Map<string, AgentTokenContextLike | undefined>;
  fallback?: EndpointTokenConfig;
  usageType?: string | null;
  appConfig?: AppConfig;
  primaryEndpoint?: string | null;
  summarizationTokenConfig?: ResolvedSummarizationTokenConfig;
  resolver?: (
    usage?: Pick<UsageMetadata, 'agentId' | 'usage_type'> | null,
  ) => EndpointTokenConfig | undefined;
  usage?: Pick<UsageMetadata, 'agentId' | 'usage_type'> | null;
}): EndpointTokenConfig | undefined {
  if (resolver) {
    return resolver(usage);
  }
  if (usageType === 'summarization') {
    const hasBaseURLOverride =
      summarizationTokenConfig?.hasBaseURLOverride ??
      hasSummarizationBaseURLOverride(appConfig?.summarization?.parameters);
    /** Any explicit `summarization.parameters.baseURL` redirects transport away
     *  from configured custom endpoints (same- or cross-endpoint), so never
     *  apply a custom endpoint's pricing to the redirected call. */
    if (hasBaseURLOverride) {
      return undefined;
    }
    const summarizationResolved =
      summarizationTokenConfig != null
        ? summarizationTokenConfig
        : (() => {
            const parsed = resolveCanonicalEndpoint(appConfig?.summarization?.provider, appConfig);
            if (!parsed) {
              return undefined;
            }
            return {
              endpoint: parsed.canonical,
              sdkProvider: parsed.sdkProvider,
              isCustom: parsed.customEndpointConfig != null,
              hasBaseURLOverride: false,
              endpointTokenConfig: parsed.customEndpointConfig
                ? resolveCustomBillingConfigSync(parsed.customEndpointConfig)
                : undefined,
            };
          })();
    if (summarizationResolved) {
      const agentContext =
        agentId != null && agentToolContexts?.has(agentId)
          ? agentToolContexts.get(agentId)
          : undefined;
      const rawAgentEndpoint = agentContext?.endpoint ?? primaryEndpoint;
      const agentResolved = resolveCanonicalEndpoint(rawAgentEndpoint, appConfig);
      const agentSdkProvider =
        agentContext?.fileEncodingAgent?.provider ?? agentResolved?.sdkProvider;
      /** Mirrors `run.ts` (`resolveBuiltInClientOverrides`) and the SDK's
       *  `buildSummarizationClientConfig`: when a built-in summarization
       *  provider matches a custom agent's normalized SDK provider (e.g.
       *  `openAI` for an OpenAI-compatible custom endpoint) without a baseURL
       *  override, execution reuses the agent's custom client. */
      const reusesCustomAgentClient =
        !summarizationResolved.isCustom &&
        agentResolved?.customEndpointConfig != null &&
        agentSdkProvider === summarizationResolved.sdkProvider &&
        getWithheldCredential({
          appConfig,
          isNamed: false,
          endpoint: rawAgentEndpoint ?? '',
          parameters: appConfig?.summarization?.parameters,
        }) == null;
      if (agentResolved?.canonical !== summarizationResolved.endpoint && !reusesCustomAgentClient) {
        return summarizationResolved.endpointTokenConfig;
      }
    }
  }
  if (agentId != null && byAgentId?.has(agentId)) {
    return byAgentId.get(agentId);
  }
  if (agentId != null && agentToolContexts?.has(agentId)) {
    return agentToolContexts.get(agentId)?.endpointTokenConfig;
  }
  return fallback;
}

/**
 * The `context` a run stamps on the usage transactions it records on exit. A stopped run
 * still owns what it consumed — the abort route only signals — so it records under
 * `'abort'` rather than skipping, and a completed run under `'message'`.
 */
export function resolveRunUsageContext(aborted: boolean): 'abort' | 'message' {
  return aborted ? 'abort' : 'message';
}

/**
 * Whether a run already recorded provider-reported consumption for this response.
 * `BaseClient` falls back to text-count billing whenever the recorded usage has no
 * positive output count, which would charge the prompt a second time after
 * {@link recordCollectedUsage} debited it — a stopped call may report input tokens
 * and no output. An all-zero report is treated as unreported so the estimate still applies.
 */
export function hasRecordedProviderUsage(
  usage: Pick<UsageMetadata, 'input_tokens' | 'output_tokens'> | null | undefined,
): boolean {
  return usage != null && ((usage.input_tokens ?? 0) > 0 || (usage.output_tokens ?? 0) > 0);
}

const NON_PRIMARY_USAGE_TYPES: ReadonlySet<string> = new Set([
  'summarization',
  'subagent',
  'sequential',
]);

/**
 * Whether any primary (response) call in the collected usage reported consumption. The stream
 * aggregate {@link recordCollectedUsage} returns takes its input from the first primary entry
 * only, so a later cancelled call that reported input alone is billed yet invisible there.
 */
export function hasRecordedPrimaryUsage(
  collectedUsage: ReadonlyArray<UsageMetadata | null | undefined> | null | undefined,
): boolean {
  return (
    collectedUsage?.some(
      (usage) =>
        usage != null &&
        !NON_PRIMARY_USAGE_TYPES.has(usage.usage_type ?? '') &&
        hasRecordedProviderUsage(usage),
    ) === true
  );
}

/** A pre-pruning estimate, not measured usage. Stored history can exceed one request's budget. */
export function getAgentPromptTokenEstimate(
  promptTokens: number,
  maxContextTokens?: number,
): number {
  return maxContextTokens != null && Number.isFinite(maxContextTokens) && maxContextTokens > 0
    ? Math.min(promptTokens, maxContextTokens)
    : promptTokens;
}

export interface FallbackTokenUsageParams {
  /** Usage the run already recorded for this response, when it recorded any. */
  usage?:
    | (Pick<UsageMetadata, 'input_tokens' | 'output_tokens'> & { reasoning_tokens?: number })
    | null;
  /** Every entry the run collected; a billed call the aggregate hides still suppresses the estimate. */
  collectedUsage?: ReadonlyArray<UsageMetadata | null | undefined> | null;
  promptTokens?: number;
  maxContextTokens?: number;
  completionTokens?: number;
  /** Terminal error content suppresses estimates, never the run's reported-usage settlement. */
  contentParts?: ReadonlyArray<Pick<TMessageContentParts, 'type'> | null | undefined>;
  /** Whether the run was stopped; labels the row when no explicit `context` is given. */
  aborted?: boolean;
  /** Explicit transaction label; otherwise derived from `aborted`. */
  context?: string;
  /** Transaction fields the caller owns: user, conversation, message, model, config. */
  txMetadata: Omit<TxMetadata, 'context'>;
}

/**
 * Text-count billing for a response whose provider usage was never recorded — the
 * fallback `BaseClient` takes when the recorded usage has no positive output count.
 * Once provider usage was recorded it is already billed, so this records nothing
 * (see {@link hasRecordedProviderUsage}). A reasoning count the estimate cannot see is
 * billed as its own `'reasoning'` row. Failures are logged, never thrown, so a billing
 * error cannot fail the response that was already produced.
 */
export async function recordFallbackTokenUsage(
  deps: Pick<RecordUsageDeps, 'spendTokens'>,
  {
    usage,
    collectedUsage,
    promptTokens,
    maxContextTokens,
    completionTokens,
    contentParts,
    aborted = false,
    context = resolveRunUsageContext(aborted),
    txMetadata,
  }: FallbackTokenUsageParams,
): Promise<void> {
  if (
    hasRecordedPrimaryUsage(collectedUsage) ||
    hasRecordedProviderUsage(usage) ||
    contentParts?.some((part) => part?.type === ContentTypes.ERROR)
  ) {
    return;
  }
  try {
    await deps.spendTokens(
      { ...txMetadata, context },
      {
        promptTokens:
          promptTokens == null
            ? promptTokens
            : getAgentPromptTokenEstimate(promptTokens, maxContextTokens),
        completionTokens,
      },
    );
    const reasoningTokens = usage?.reasoning_tokens;
    if (typeof reasoningTokens === 'number') {
      await deps.spendTokens(
        { ...txMetadata, context: 'reasoning' },
        { completionTokens: reasoningTokens },
      );
    }
  } catch (error) {
    logger.error(
      '[recordFallbackTokenUsage] Error recording token usage',
      getSafeErrorMetadata(error),
    );
  }
}

export interface RecordUsageParams {
  user: string;
  conversationId: string;
  collectedUsage: UsageMetadata[];
  model?: string;
  context?: string;
  messageId?: string;
  balance?: Partial<TCustomConfig['balance']> | null;
  transactions?: Partial<TTransactionsConfig>;
  endpointTokenConfig?: EndpointTokenConfig;
  /**
   * Per-usage endpoint token config resolver for multi-endpoint graphs. Called
   * with each usage item; when provided it is authoritative — its result prices
   * that item, including `undefined` (built-in pricing for a known agent with no
   * configured rates). It owns its own fallback to the primary config for
   * untagged/unknown agents (see {@link resolveAgentTokenConfig}). Single-config
   * callers (responses.js / openai.js) omit it and use `endpointTokenConfig`.
   */
  resolveEndpointTokenConfig?: (usage: UsageMetadata) => EndpointTokenConfig | undefined;
  /** The reservation of the run that this usage belongs to, which its cost is taken from first. */
  hold?: BalanceHold;
}

export interface RecordUsageResult {
  input_tokens: number;
  output_tokens: number;
}

/** Charged, but no part of the answer that the message shows. */
const HIDDEN_USAGE_TYPES: ReadonlySet<string> = new Set(['subagent', 'sequential']);

/** What a message says its answer took: the prompt of its first call, and all its visible output. */
export function getCollectedTotals(
  collectedUsage: ReadonlyArray<UsageMetadata | null | undefined>,
): RecordUsageResult {
  const own = collectedUsage.filter(
    (usage) => usage != null && !HIDDEN_USAGE_TYPES.has(usage.usage_type ?? ''),
  );
  const first = own.find((usage) => usage?.usage_type !== 'summarization');
  return {
    input_tokens: first ? splitUsage(first).totalInput : 0,
    output_tokens: own.reduce((sum, usage) => sum + (usage ? splitUsage(usage).completion : 0), 0),
  };
}

export interface DetachedSubagentUsageRecorderParams {
  user: string;
  conversationId: string;
  model?: string;
  messageId?: string;
  balance?: Partial<TCustomConfig['balance']> | null;
  transactions?: Partial<TTransactionsConfig>;
  endpointTokenConfig?: EndpointTokenConfig;
  endpointTokenConfigByAgentId?: Map<string, EndpointTokenConfig | undefined>;
}

/**
 * Records token usage for collected LLM calls and spends tokens against balance.
 * This handles both sequential execution (tool calls) and parallel execution (multiple agents).
 *
 * When `pricing` and `bulkWriteOps` deps are provided, prepares all transaction documents
 * in-memory first, then writes them in a single `insertMany` + one `updateBalance` call.
 */
export async function recordCollectedUsage(
  deps: RecordUsageDeps,
  params: RecordUsageParams,
): Promise<RecordUsageResult | undefined> {
  const {
    user,
    model,
    balance,
    messageId,
    transactions,
    conversationId,
    collectedUsage,
    endpointTokenConfig,
    resolveEndpointTokenConfig,
    hold,
    context = 'message',
  } = params;

  if (!collectedUsage || !collectedUsage.length) {
    return;
  }

  const messageUsages: UsageMetadata[] = [];
  const summarizationUsages: UsageMetadata[] = [];
  const subagentUsages: UsageMetadata[] = [];
  /** Hidden sequential-agent calls: billed, but excluded from the reported
   *  output total since their output never reaches the visible message */
  const sequentialUsages: UsageMetadata[] = [];
  for (const usage of collectedUsage) {
    if (usage == null) {
      continue;
    }
    if (usage.usage_type === 'summarization') {
      summarizationUsages.push(usage);
    } else if (usage.usage_type === 'subagent') {
      subagentUsages.push(usage);
    } else if (usage.usage_type === 'sequential') {
      sequentialUsages.push(usage);
    } else {
      messageUsages.push(usage);
    }
  }

  const { pricing, bulkWriteOps } = deps;
  const useBulk = pricing && bulkWriteOps;

  const processUsageGroup = (
    usages: UsageMetadata[],
    usageContext: string,
    docs: PreparedEntry[],
  ): void => {
    for (const usage of usages) {
      if (!usage) {
        continue;
      }

      const {
        inputOnly,
        cacheCreation,
        cacheCreation1h,
        cacheCreation12h,
        cacheRead,
        cacheReported,
        completion,
      } = splitUsage(usage);

      const txMetadata: TxMetadata = {
        user,
        balance,
        messageId,
        transactions,
        conversationId,
        /** Price with the producing agent's endpoint config when a resolver is
         *  provided (multi-endpoint graphs); it owns the fallback to the primary
         *  config, so `undefined` here means built-in pricing, not the batch one. */
        endpointTokenConfig: resolveEndpointTokenConfig
          ? resolveEndpointTokenConfig(usage)
          : endpointTokenConfig,
        context: usageContext,
        model: usage.model ?? model,
      };

      if (useBulk) {
        const entries = cacheReported
          ? prepareStructuredTokenSpend(
              txMetadata,
              {
                promptTokens: {
                  input: inputOnly,
                  write: cacheCreation,
                  ...(cacheCreation1h > 0 && { write1h: cacheCreation1h }),
                  ...(cacheCreation12h > 0 && { write12h: cacheCreation12h }),
                  read: cacheRead,
                },
                completionTokens: completion,
              },
              pricing,
            )
          : prepareTokenSpend(
              txMetadata,
              {
                promptTokens: inputOnly,
                completionTokens: completion,
              },
              pricing,
            );
        docs.push(...entries);
        continue;
      }

      if (cacheReported) {
        deps
          .spendStructuredTokens(txMetadata, {
            promptTokens: {
              input: inputOnly,
              write: cacheCreation,
              ...(cacheCreation1h > 0 && { write1h: cacheCreation1h }),
              ...(cacheCreation12h > 0 && { write12h: cacheCreation12h }),
              read: cacheRead,
            },
            completionTokens: completion,
          })
          .catch((err) => {
            logger.error(
              `[packages/api #recordCollectedUsage] Error spending structured ${usageContext} tokens`,
              err,
            );
          });
        continue;
      }

      deps
        .spendTokens(txMetadata, {
          promptTokens: inputOnly,
          completionTokens: completion,
        })
        .catch((err) => {
          logger.error(
            `[packages/api #recordCollectedUsage] Error spending ${usageContext} tokens`,
            err,
          );
        });
    }
  };

  const allDocs: PreparedEntry[] = [];
  processUsageGroup(messageUsages, context, allDocs);
  processUsageGroup(summarizationUsages, 'summarization', allDocs);
  /**
   * Subagent child-run usage is billed in full (transactions + balance) but
   * excluded from the reported output total: the result's `output_tokens`
   * becomes the parent response message's `tokenCount` (see BaseClient's
   * `getStreamUsage` consumer), and child output the parent never saw would
   * distort next-turn context accounting by orders of magnitude.
   */
  processUsageGroup(subagentUsages, 'subagent', allDocs);
  processUsageGroup(sequentialUsages, 'sequential', allDocs);
  if (useBulk && allDocs.length > 0) {
    try {
      await bulkWriteTransactions({ user, docs: allDocs, hold }, bulkWriteOps);
    } catch (err) {
      logger.error(
        '[packages/api #recordCollectedUsage] Error in bulk write',
        getSafeErrorMetadata(err),
      );
    }
  }

  return getCollectedTotals(collectedUsage);
}

/**
 * Creates an immutable, request-independent billing adapter for detached child
 * calls. The recorder owns pricing selection and failure isolation so legacy
 * controllers only provide their database dependencies and request snapshot.
 */
export function createDetachedSubagentUsageRecorder(
  deps: RecordUsageDeps,
  params: DetachedSubagentUsageRecorderParams,
): (usage: UsageMetadata) => Promise<void> {
  const billing = {
    ...params,
    endpointTokenConfigByAgentId:
      params.endpointTokenConfigByAgentId == null
        ? undefined
        : new Map(params.endpointTokenConfigByAgentId),
  };
  /** The API key the run acts for. A detached child bills after the run's request ended, from
   * a context that carries only its owner, so its spend is attributed to the key here. */
  const keyId = getKeyId();
  const attributed = <T>(write: () => Promise<T>): Promise<T> =>
    keyId == null || getKeyId() === keyId
      ? write()
      : tenantStorage.run({ ...tenantStorage.getStore(), keyId }, write);
  return async (usage) => {
    try {
      if (deps.isPrincipalActive != null && !(await deps.isPrincipalActive(billing.user))) {
        return;
      }
      await attributed(() =>
        recordCollectedUsage(deps, {
          user: billing.user,
          conversationId: billing.conversationId,
          collectedUsage: [usage],
          model: billing.model,
          context: 'subagent',
          messageId: billing.messageId,
          balance: billing.balance,
          transactions: billing.transactions,
          endpointTokenConfig: billing.endpointTokenConfig,
          resolveEndpointTokenConfig: (entry) =>
            resolveAgentTokenConfig({
              agentId: entry.agentId,
              byAgentId: billing.endpointTokenConfigByAgentId,
              fallback: billing.endpointTokenConfig,
            }),
        }),
      );
    } catch (error) {
      logger.error('[agents/usage] Failed to record detached subagent usage', error);
    }
  };
}

/** SDK-owned usage envelope re-exported for host billing consumers. */
export type SubagentUsageEvent = AgentsSubagentUsageEvent;

/**
 * Builds the host-side `subagentUsageSink` for `Run.create`. Subagent child
 * graphs execute outside the run's `streamEvents` loop, so their model calls
 * never reach the `CHAT_MODEL_END` handler (`ModelEndHandler`) — the SDK
 * reports them through this sink instead. Each event is normalized by
 * `getModelEndUsage` like a call of the main agent and tagged
 * `usage_type: 'subagent'` with the child's model/provider. Foreground child
 * calls join the parent `collectedUsage` batch. Detached calls are recognized
 * through their task-local context, billed immediately through
 * `recordDetachedUsage`, and persisted with the durable child result instead
 * of depending on a parent turn that may already have closed.
 */
export function createSubagentUsageSink(
  collectedUsage: UsageMetadata[],
  onUsage?: (usage: UsageMetadata) => void | Promise<void>,
  recordDetachedUsage?: (usage: UsageMetadata) => void | Promise<void>,
): (event: SubagentUsageEvent) => void | Promise<void> {
  return (event) => {
    const reported = getModelEndUsage({
      usage_metadata: event?.usage,
      response_metadata: event?.responseMetadata,
    });
    if (reported == null) {
      return;
    }
    const usage: UsageMetadata = { ...reported, usage_type: 'subagent' };
    if (event.model != null && event.model !== '') {
      usage.model = event.model;
    }
    if (event.provider != null && event.provider !== '') {
      usage.provider = event.provider;
    }
    /** Tag the child's agent id so the host can price this usage with the
     *  subagent's own endpoint token config (its endpoint may differ from the
     *  parent's). The same tagged object is pushed AND handed to `onUsage`. */
    const billingAgentId =
      event.memberAgentId != null && event.memberAgentId !== ''
        ? event.memberAgentId
        : event.subagentAgentId;
    if (billingAgentId != null && billingAgentId !== '') {
      usage.agentId = billingAgentId;
    }
    /** Usage emission is observability/UI plumbing. It must never prevent the
     * authoritative billing path from running when a detached child outlives
     * its parent transport. The host emitter normally contains its own error
     * handling; this boundary also protects custom hosts and synchronous
     * lifecycle failures. */
    const emitUsage = () => {
      try {
        const emitted = onUsage?.(usage);
        if (emitted != null) {
          void Promise.resolve(emitted).catch((err) => {
            logger.warn('[createSubagentUsageSink] Failed to emit subagent usage', err);
          });
        }
      } catch (err) {
        logger.warn('[createSubagentUsageSink] Failed to emit subagent usage', err);
      }
    };
    /** A detached task can finish after its parent turn's one-time billing
     * flush. Its AsyncLocalStorage context therefore owns the usage: persist
     * it with the child transcript and bill it immediately. Foreground child
     * calls retain the existing parent-turn batch path. */
    if (recordDetachedUsage != null && collectDetachedSubagentUsage(usage)) {
      /** Emission is already retained/flushed by the host and must not add
       * transport latency to the child model loop. Billing is the durable
       * side effect the SDK needs to await. */
      emitUsage();
      return Promise.resolve(recordDetachedUsage(usage)).then(() => undefined);
    }
    collectedUsage.push(usage);
    /** Lets the host stream the billed child usage to the client (tagged
     *  `subagent`, so it folds into session cost/totals but not the live
     *  gauge) — child runs never reach ModelEndHandler's emit path. */
    emitUsage();
  };
}

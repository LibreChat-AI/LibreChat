import { logger } from '@librechat/data-schemas';
import type { ClaimQueuedCompaction, ContextUsageEvent, TokenCounter } from '@librechat/agents';
import type { CompactionPolicy, SummarizationConfig } from 'librechat-data-provider';
import type { BaseMessage } from '@langchain/core/messages';

/** Share of the context budget at which a run compacts before its next model call. */
export const DEFAULT_COMPACTION_THRESHOLD = 0.85;

/** Share of the context window that the SDK keeps free. */
export const DEFAULT_RESERVE_RATIO = 0.05;

/**
 * Share of the context budget at which a generic rejection reads as an overflow. Matches the
 * SDK's own corroboration ratio for providers whose overflow error carries no reason.
 */
export const OVERFLOW_PRESSURE_RATIO = 0.8;

/** LangChain's own classification for an overflow, which the SDK recovers from. */
const CONTEXT_OVERFLOW_CODE = 'CONTEXT_OVERFLOW';

/** In-flight model calls remembered per callback; a call that never settles is evicted. */
const MAX_TRACKED_CALLS = 32;

const MAX_CAUSE_DEPTH = 4;

/**
 * Rejections that say nothing about why. Bedrock's ValidationException wording reaches LibreChat
 * through OpenAI-compatible gateways without a status, and a bare 400 says even less. Neither
 * proves an overflow, so each is read as one only when the prompt was near the budget.
 */
const GENERIC_REJECTIONS: readonly RegExp[] = [
  /\bthe provided request is not valid\b/i,
  /^\s*(?:400\s+)?(?:bad request|invalid request)[.!]?\s*$/i,
  /^\s*400 status code \(no body\)\s*$/i,
];

/** Statuses a prompt that is too large plausibly comes back with. */
const OVERFLOW_STATUSES = new Set([400, 413, 422]);

export interface ResolvedCompactionPolicy {
  /** Share of the budget that triggers compaction before a model call, or `undefined` when off. */
  threshold?: number;
  overflowRecovery: boolean;
}

/** Defaults: compact at 85% of the budget, and recover from a likely overflow. */
export function resolveCompactionPolicy(policy?: CompactionPolicy): ResolvedCompactionPolicy {
  const overflowRecovery = policy?.overflowRecovery !== false;
  const threshold = policy?.threshold;
  if (threshold === false) {
    return { threshold: undefined, overflowRecovery };
  }
  const valid = typeof threshold === 'number' && threshold > 0 && threshold <= 1;
  return { threshold: valid ? threshold : DEFAULT_COMPACTION_THRESHOLD, overflowRecovery };
}

/** Half of the size at which a run compacts, or cuts its history where it does not. */
export function halfCompactionSize(
  maxContextTokens: number,
  config?: Pick<SummarizationConfig, 'compaction' | 'reserveRatio'> | null,
): number {
  const { threshold = 1 } = resolveCompactionPolicy(config?.compaction);
  const reserve = config?.reserveRatio ?? DEFAULT_RESERVE_RATIO;
  return (maxContextTokens * (1 - reserve) * threshold) / 2;
}

export interface ContextPressure {
  /** Latest prompt size as a share of the budget, or `undefined` before anything is known. */
  ratio(): number | undefined;
  /** Share of the budget the instructions and tool schemas alone take, which compaction
   * cannot reduce, or `undefined` before the SDK has measured a model call. */
  overhead(): number | undefined;
  /** Updates the ratio from a context-usage snapshot of this agent's model call. */
  observe(event: ContextUsageEvent): void;
}

/**
 * Tracks how full one agent's context is during a run. Seeded with the history the run starts
 * from, then replaced by the SDK's own measurement before each model call.
 */
export function createContextPressure({
  agentId,
  budget,
  initialTokens,
  calibrationRatio,
}: {
  agentId: string;
  budget?: number;
  /** Uncalibrated tokens of the history the run starts from. */
  initialTokens?: number;
  calibrationRatio?: number;
}): ContextPressure {
  const scale = isPositive(calibrationRatio) ? calibrationRatio : 1;
  let latest =
    isPositive(budget) && isPositive(initialTokens) ? (initialTokens * scale) / budget : undefined;
  let fixed: number | undefined;
  return {
    ratio: () => latest,
    overhead: () => fixed,
    observe(event) {
      if (event.agentId != null && event.agentId !== agentId) {
        return;
      }
      const limit = isPositive(event.contextBudget) ? event.contextBudget : budget;
      const tokens = event.prePruneContextTokens;
      if (!isPositive(limit) || tokens == null || !Number.isFinite(tokens)) {
        return;
      }
      fixed = (event.effectiveInstructionTokens ?? 0) / limit;
      latest = (tokens + (event.effectiveInstructionTokens ?? 0)) / limit;
    },
  };
}

/** Sums the run's starting history from the per-message token map. */
export function sumTokenCounts(map?: Record<string, number>): number | undefined {
  if (map == null) {
    return undefined;
  }
  let total = 0;
  for (const value of Object.values(map)) {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
      total += value;
    }
  }
  return total > 0 ? total : undefined;
}

/**
 * Claims a compaction at a model boundary once the context crosses the threshold, after giving a
 * compaction the user queued the first chance. The SDK honors one claim per run, so a crossing
 * compacts at most once and the pruner covers the rest of the run. When the instructions and
 * tool schemas alone reach the threshold, summarizing history cannot bring the prompt below it,
 * so no claim is made; otherwise every turn would pay for a compaction that changes nothing.
 */
export function createThresholdClaim({
  pressure,
  threshold,
  claim,
}: {
  pressure: ContextPressure;
  threshold: number;
  claim?: ClaimQueuedCompaction;
}): ClaimQueuedCompaction {
  return async (boundary, signal) => {
    if (claim != null && (await claim(boundary, signal)) === true) {
      return true;
    }
    if (boundary !== 'model') {
      return false;
    }
    const ratio = pressure.ratio();
    if (ratio == null || ratio < threshold) {
      return false;
    }
    const overhead = pressure.overhead();
    if (overhead != null && overhead >= threshold) {
      logger.debug('[compaction] Skipping: instructions and tools alone fill the threshold', {
        overhead: Number(overhead.toFixed(3)),
        threshold,
      });
      return false;
    }
    logger.info('[compaction] Compacting before the model call: context crossed the threshold', {
      ratio: Number(ratio.toFixed(3)),
      threshold,
    });
    return true;
  };
}

export interface OverflowSignalCallback {
  readonly name: 'librechat-context-overflow-signal';
  readonly awaitHandlers: true;
  readonly handleChatModelStart: (
    llm: unknown,
    messages: BaseMessage[][],
    runId: string,
    parentRunId?: string,
    extraParams?: Record<string, unknown>,
    tags?: string[],
    metadata?: Record<string, unknown>,
  ) => void;
  readonly handleLLMEnd: (output: unknown, runId: string) => void;
  readonly handleLLMError: (error: unknown, runId: string) => void;
}

type TrackedCall = { messages: BaseMessage[]; summarization: boolean };

/**
 * Marks a generic provider rejection of a near-full context as LangChain's `CONTEXT_OVERFLOW`, the
 * classification the SDK's recovery acts on. LangChain classifies provider errors the same way, by
 * stamping `lc_error_code` on the error before it is rethrown; `awaitHandlers` makes the stamp
 * land before the SDK reads it.
 *
 * - A model call is marked once per run: the SDK compacts and retries it, and a second rejection
 *   surfaces instead of looping.
 * - A summarizer call is marked while the context is near the budget, and after any mark in the
 *   run, so the SDK keeps shrinking the summarizer's input (tool output first, then the retained
 *   tail) until the request fits. The SDK bounds those attempts.
 *
 * "Near the budget" is the larger of the request's own size and the agent's context usage. The
 * SDK masks old tool output once usage passes 80%, so a request can be far smaller than the
 * history it stands for and still be the one a provider with a smaller real window rejects.
 */
export function createOverflowSignal({
  budget,
  tokenCounter,
  calibrationRatio,
  pressure,
}: {
  budget?: number;
  tokenCounter?: TokenCounter;
  calibrationRatio?: number;
  pressure?: ContextPressure;
}): OverflowSignalCallback {
  const calls = new Map<string, TrackedCall>();
  let marked = false;
  let modelMarks = 0;
  const scale = isPositive(calibrationRatio) ? calibrationRatio : 1;

  const estimate = (messages: BaseMessage[]): number => {
    let total = 0;
    for (const message of messages) {
      total += countMessage(message, tokenCounter);
    }
    return total * scale;
  };

  return Object.freeze({
    name: 'librechat-context-overflow-signal' as const,
    awaitHandlers: true as const,
    handleChatModelStart(
      _llm: unknown,
      messages: BaseMessage[][],
      runId: string,
      _parentRunId?: string,
      _extraParams?: Record<string, unknown>,
      _tags?: string[],
      metadata?: Record<string, unknown>,
    ) {
      if (!isPositive(budget) || typeof runId !== 'string') {
        return;
      }
      if (calls.size >= MAX_TRACKED_CALLS) {
        const [oldest] = calls.keys();
        calls.delete(oldest);
      }
      calls.set(runId, {
        messages: messages?.[0] ?? [],
        summarization: metadata?.summarization === true,
      });
    },
    handleLLMEnd(_output: unknown, runId: string) {
      calls.delete(runId);
    },
    handleLLMError(error: unknown, runId: string) {
      const call = calls.get(runId);
      calls.delete(runId);
      if (call == null || !isPositive(budget) || !isGenericRejection(error)) {
        return;
      }
      if (!call.summarization && modelMarks > 0) {
        return;
      }
      const tokens = estimate(call.messages);
      const ratio = Math.max(tokens / budget, pressure?.ratio() ?? 0);
      const pressured = ratio >= OVERFLOW_PRESSURE_RATIO;
      if (!pressured && !(call.summarization && marked)) {
        return;
      }
      if (!stampOverflow(error)) {
        return;
      }
      marked = true;
      if (!call.summarization) {
        modelMarks += 1;
      }
      logger.warn('[compaction] Treating a generic provider rejection as a context overflow', {
        ratio: Number(ratio.toFixed(3)),
        estimatedTokens: Math.round(tokens),
        budget,
        summarization: call.summarization,
      });
    },
  });
}

function isPositive(value: number | undefined | null): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function countMessage(message: BaseMessage, tokenCounter?: TokenCounter): number {
  if (tokenCounter != null) {
    try {
      const counted = tokenCounter(message);
      if (Number.isFinite(counted) && counted >= 0) {
        return counted;
      }
    } catch {
      /** Fall through to the character estimate. */
    }
  }
  const content = message?.content;
  const text = typeof content === 'string' ? content : JSON.stringify(content ?? '');
  return Math.ceil(text.length / 4);
}

function readProperty(value: object, key: string): unknown {
  try {
    return Reflect.get(value, key);
  } catch {
    return undefined;
  }
}

/** A rejection with no reason, a plausible status, and no classification of its own. */
function isGenericRejection(error: unknown): error is object {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  const code = readProperty(error, 'lc_error_code');
  if (typeof code === 'string' && code.length > 0) {
    return false;
  }
  const status = readProperty(error, 'status') ?? readProperty(error, 'statusCode');
  if (typeof status === 'number' && !OVERFLOW_STATUSES.has(status)) {
    return false;
  }
  let current: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && current != null; depth++) {
    if (typeof current === 'string') {
      return matchesGeneric(current);
    }
    if (typeof current !== 'object') {
      return false;
    }
    const message = readProperty(current, 'message');
    if (typeof message === 'string' && matchesGeneric(message)) {
      return true;
    }
    const nested = readProperty(current, 'error');
    current = nested ?? readProperty(current, 'cause');
  }
  return false;
}

function matchesGeneric(message: string): boolean {
  return GENERIC_REJECTIONS.some((pattern) => pattern.test(message));
}

function stampOverflow(error: object): boolean {
  try {
    Reflect.set(error, 'lc_error_code', CONTEXT_OVERFLOW_CODE);
    return readProperty(error, 'lc_error_code') === CONTEXT_OVERFLOW_CODE;
  } catch {
    return false;
  }
}

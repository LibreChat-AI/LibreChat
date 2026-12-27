import { logger } from '@librechat/data-schemas';
import type { TContextUsageEvent, TResponseUsage, TTokenUsageEvent } from 'librechat-data-provider';
import type { UsageMetadata } from '~/stream/interfaces/IJobStore';
import type { EndpointTokenConfig } from '~/types/tokens';
import type { EncodingName } from '~/utils/tokenizer';
import type { ModelEndUsageEvent } from './usage';
import type { PricingFns } from './transactions';
import {
  computeUsageCostUSD,
  priorRunOutputTokens,
  aggregateEmittedUsage,
  buildModelEndUsageEvent,
  computeSummaryUsedTokens,
  resolveRetainedToolTokens,
  buildPersistedContextUsage,
} from './usage';
import { getSafeErrorMetadata } from '~/utils/errors';
import { collectToolCallIds } from './client';

/** The newest context snapshot of a run, and what the run had done by then. */
export interface ContextUsageSink {
  latest: TContextUsageEvent | null;
  count?: number;
  /** How many model calls had reported their usage. */
  latestUsageIndex?: number;
  /** The calls whose results the snapshot already counts. */
  latestToolCallIds?: ReadonlySet<string>;
}

/** What the prices of a run's model calls come from, when `interface.contextCost` shows them. */
export interface UsageCost {
  enabled: boolean;
  pricing?: PricingFns;
  endpointTokenConfig?: EndpointTokenConfig;
  resolveEndpointTokenConfig?: (
    usage: Pick<UsageMetadata, 'agentId' | 'usage_type'>,
  ) => EndpointTokenConfig | undefined;
}

/** What a stored answer tells about its context and its cost. A type, as `metadata` needs it. */
export type UsageRecord = {
  contextUsage?: TContextUsageEvent;
  /** The context after this turn shortened it, for a chat that has no snapshot to show. */
  summaryUsedTokens?: number;
  usage?: TResponseUsage;
};

/**
 * Notes a snapshot, which comes right before its model call. Call it before anything that waits:
 * the usage of a call running beside this one could otherwise count as reported before it.
 */
export function recordContextUsage(
  sink: ContextUsageSink,
  snapshot: TContextUsageEvent,
  {
    events,
    contentParts,
  }: {
    events?: ReadonlyArray<TTokenUsageEvent> | null;
    contentParts?: ReadonlyArray<unknown> | null;
  },
): void {
  sink.latest = snapshot;
  sink.count = (sink.count ?? 0) + 1;
  sink.latestUsageIndex = events?.length ?? 0;
  /** Ids, not an index: the end of a turn still changes the order of the content. */
  sink.latestToolCallIds = collectToolCallIds(contentParts);
}

/**
 * The usage of one model call as a chat gets it, with its price when `interface.contextCost` is on.
 * The price is that of the agent that made the call, whose endpoint may have rates of its own.
 */
export function priceUsageEvent(
  { agentId, ...event }: ModelEndUsageEvent,
  cost?: UsageCost | null,
): Omit<ModelEndUsageEvent, 'agentId'> {
  if (cost?.enabled !== true || !cost.pricing) {
    return event;
  }
  try {
    const endpointTokenConfig = cost.resolveEndpointTokenConfig
      ? cost.resolveEndpointTokenConfig({ agentId, usage_type: event.usage_type })
      : cost.endpointTokenConfig;
    return { ...event, cost: computeUsageCostUSD(event, cost.pricing, endpointTokenConfig) };
  } catch (error) {
    logger.warn('[priceUsageEvent] Failed to compute usage cost', getSafeErrorMetadata(error));
    return event;
  }
}

/** The context and the cost that an answer is stored with, from what its run reported. */
export function buildUsageRecord({
  sink,
  events,
  encoding,
  contentParts,
  maxCountChars,
  stoppedAtToolLimit,
}: {
  sink?: ContextUsageSink | null;
  events: ReadonlyArray<TTokenUsageEvent>;
  encoding: EncodingName;
  contentParts?: ReadonlyArray<unknown> | null;
  /** `endpoints.agents.maxRetainedToolCountChars` */
  maxCountChars?: number;
  stoppedAtToolLimit: boolean;
}): UsageRecord {
  const record: UsageRecord = {};
  const snapshot = sink?.latest;
  const index = sink?.latestUsageIndex ?? 0;
  const runId = snapshot?.runId;
  /**
   * A snapshot is kept only if its own call has answered. Another run working beside it does not
   * count, nor does the call that writes a summary: `completedOutputTokens` would be theirs.
   * Events without a run id come from older versions and match any snapshot.
   */
  const answered = events
    .slice(index)
    .some(
      (event) =>
        event.usage_type == null && (runId == null || event.runId == null || event.runId === runId),
    );
  if (snapshot && answered) {
    record.contextUsage = buildPersistedContextUsage(snapshot, events, {
      retainedToolTokens: resolveRetainedToolTokens({
        encoding,
        contentParts,
        maxCountChars,
        stoppedAtToolLimit,
        priorToolCallIds: sink?.latestToolCallIds,
      }),
    });
  }
  /**
   * Kept whenever the turn shortened its context, whether or not the snapshot is. Without either,
   * a chat adds up the history that the summary replaced and shows a full context for good. What
   * earlier calls of this turn wrote is taken out: the answer's own `tokenCount` holds it as well.
   */
  const summaryUsedTokens = computeSummaryUsedTokens(
    snapshot,
    priorRunOutputTokens(events, index, runId),
  );
  if (summaryUsedTokens != null) {
    record.summaryUsedTokens = summaryUsedTokens;
  }
  const usage = aggregateEmittedUsage(events);
  if (usage) {
    record.usage = usage;
  }
  return record;
}

type ModelEndOutput = Parameters<typeof buildModelEndUsageEvent>[0]['output'];

export interface UsageMeter {
  /** Takes what a model call used. */
  add(usage: UsageMetadata, call?: { output?: ModelEndOutput; runId?: string }): void;
  /** Takes the context that the next model call gets. */
  show(snapshot: TContextUsageEvent, contentParts: ReadonlyArray<unknown>): void;
  read(
    answer: Omit<Parameters<typeof buildUsageRecord>[0], 'sink' | 'events'>,
  ): UsageRecord | undefined;
}

/** Collects the context and the cost of a run that streams neither, for its stored answer. */
export function createUsageMeter(cost: UsageCost): UsageMeter {
  const events: TTokenUsageEvent[] = [];
  const sink: ContextUsageSink = { latest: null };
  return {
    add(usage, { output, runId } = {}) {
      const { usage_type: type, ...event } = priceUsageEvent(
        buildModelEndUsageEvent({ usage, output, runId, seq: events.length + 1 }),
        cost,
      );
      events.push({ ...event, ...(type && type !== 'message' && { usage_type: type }) });
    },
    show(snapshot, contentParts) {
      recordContextUsage(sink, snapshot, { events, contentParts });
    },
    read(answer) {
      const record = buildUsageRecord({ ...answer, sink, events });
      return Object.keys(record).length > 0 ? record : undefined;
    },
  };
}

import { logger } from '@librechat/data-schemas';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { EventHandler } from '@librechat/agents';
import type { UsageMetadata } from '~/stream/interfaces/IJobStore';
import type { RecordUsageResult } from './usage';
import { getCollectedTotals, resolveRunUsageContext } from './usage';
import { getSafeErrorMetadata } from '~/utils/errors';

/**
 * Charges a run's model calls as they end, so that a run whose process dies has paid for the calls
 * it finished. Only one write is under way at a time; calls that end meanwhile go into the next.
 */
export interface UsageCharger {
  /** Charges the calls that ended since the last charge. The run does not wait for it. */
  charge: () => void;
  /** Charges what is left at the end of the run, waits for it, and adds up the whole run. */
  settle: (aborted: boolean) => Promise<RecordUsageResult | undefined>;
  /** The run's handlers, charging a model call once its end was handled. */
  handlers: <T extends Partial<Record<string, EventHandler>> | undefined>(handlers: T) => T;
  /** The run's subagent sink, charging each call it collects. */
  sink: <E>(collect: (event: E) => void | Promise<void>) => (event: E) => void | Promise<void>;
}

const MODEL_END = 'on_chat_model_end';

export interface UsageChargerParams {
  /** What the run collected so far. An entry is only added once its call is complete. */
  collectedUsage: UsageMetadata[];
  signal?: AbortSignal;
  /** Writes these entries. One that fails is not repeated: it may have been written. */
  record: (usage: UsageMetadata[], context: 'abort' | 'message') => Promise<unknown>;
}

export function createUsageCharger({
  collectedUsage,
  signal,
  record,
}: UsageChargerParams): UsageCharger {
  /** A call can end in a context of its own. A charge needs the run's: its tenant, key and ticket. */
  const inRun = AsyncLocalStorage.snapshot();
  let sent = 0;
  let writing: Promise<void> | undefined;
  let stopped: boolean | undefined;

  const send = async (usage: UsageMetadata[]): Promise<void> => {
    try {
      await record(usage, resolveRunUsageContext(stopped ?? signal?.aborted === true));
    } catch (error) {
      logger.error('[agents/charger] Error charging model calls', getSafeErrorMetadata(error));
    }
  };

  const write = async (): Promise<void> => {
    while (sent < collectedUsage.length) {
      const usage = collectedUsage.slice(sent);
      sent = collectedUsage.length;
      await send(usage);
    }
    writing = undefined;
  };

  const charge = (): void => {
    if (writing || sent >= collectedUsage.length) return;
    writing = inRun(write);
  };

  return {
    charge,
    settle: async (aborted) => {
      stopped = aborted;
      charge();
      await writing;
      return collectedUsage.length > 0 ? getCollectedTotals(collectedUsage) : undefined;
    },
    handlers: (handlers) => {
      const ended = handlers?.[MODEL_END];
      if (!ended) return handlers;
      const handle: EventHandler['handle'] = async (...args) => {
        try {
          await ended.handle(...args);
        } finally {
          charge();
        }
      };
      return { ...handlers, [MODEL_END]: { handle } };
    },
    sink: (collect) => (event) => {
      const collected = collect(event);
      charge();
      return collected;
    },
  };
}

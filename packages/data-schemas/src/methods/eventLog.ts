import { MANUAL_SUBSCRIPTION_EVENT } from 'librechat-data-provider';
import type { EventActivityOutcome } from 'librechat-data-provider';
import type { QueryFilter } from 'mongoose';
import type { EventLogRecord } from '~/models/eventLog';
import { EVENT_LOG_LABEL_MAX_LENGTH, EVENT_LOG_URL_MAX_LENGTH } from '~/models/eventLog';
import { tenantPartitionFilter } from '~/models/plugins/tenantIsolation';
import { runAsSystem, tenantStorage } from '~/config/tenantContext';
import { tenantSafeBulkWrite } from '~/utils/tenantBulkWrite';
import { createAgentEventLogModel } from '~/models/eventLog';
import { createChannelIndexGate } from './channelIndexes';

/** What names one event for one subscription, before anything is decided about it. */
export interface EventLogDraft {
  key: string;
  /** The event and subscription, however the event is routed: shared by every chat it reaches. */
  pair: string;
  user: string;
  tenantId?: string | null;
  subscription: string;
  agentId: string;
  connection: string;
  type: string;
  item?: string;
  label?: string;
  url?: string;
  actor?: string;
  occurredAt?: Date;
  at: Date;
  expiresAt: Date;
}

/**
 * One decision about one event for one subscription. `pending` claims the event for the
 * subscription before it is queued; `skipped` records why its rules turned it away.
 */
export type EventLogDecision =
  | (EventLogDraft & { outcome: 'pending'; mode: 'start' | 'continue' })
  | (EventLogDraft & { outcome: 'skipped'; reason: string; rule?: number });

/** How a claimed event ended up: queued under a delivery key, a replay, or not queued. */
interface RoutedEventSettlement {
  key: string;
  outcome: Extract<EventActivityOutcome, 'queued' | 'duplicate' | 'failed'>;
  delivery?: string;
  reason?: string;
  /** Whether what was queued started a conversation or continued one, once that is known. */
  mode?: 'start' | 'continue';
}

export type EventLogSettlement =
  | RoutedEventSettlement
  | { key: string; outcome: 'skipped'; delivery: string }
  /** Turned away after it was routed: nothing was queued for it. */
  | { key: string; outcome: 'skipped'; reason: string };

/** One entry as an owner's read is handed it. */
export type EventLogEntry = Omit<EventLogRecord, 'user' | 'tenantId' | 'expiresAt'> & {
  user: string;
};

/** Where a page of entries starts: just after the entry with this time and key. */
export interface EventLogCursor {
  at: Date;
  key: string;
}

/**
 * Whose entries a read covers: one subscription's (its owner's, or every owner's for a reader
 * allowed them), every subscription of one owner, or every entry of the caller's tenant
 * partition for a reader allowed all of them. There is no scope with nothing named.
 */
export type EventLogScope =
  | { subscription: string; owner?: string }
  | { owner: string; subscription?: undefined }
  | { tenant: true };

export type EventLogs = {
  /**
   * Writes every decision of one delivery in one round trip. An event already queued for a
   * subscription is left as it is, whatever is decided about it now: its key is returned, and
   * a `pending` decision for it must not be queued again. That holds across how it was routed,
   * so an event that once continued a chat cannot start another when it is delivered again.
   */
  decide: (decisions: readonly EventLogDecision[]) => Promise<Set<string>>;
  /** Records an accepted manual delivery once, independently of its execution outcome. */
  recordManual: (draft: EventLogDraft, delivery: string) => Promise<void>;
  /** Writes how each claimed event ended up, in one round trip. */
  settle: (settlements: readonly EventLogSettlement[]) => Promise<void>;
  /**
   * A subscription's entries, the latest first, after `before` in that order when it is given:
   * the time and key of the last entry of the page before, so entries sharing one time are
   * neither skipped nor repeated.
   */
  list: (
    scope: EventLogScope,
    page: { before?: EventLogCursor; limit: number; connections?: readonly string[] },
  ) => Promise<EventLogEntry[]>;
  /** Removes one owner's subscription's entries, as the subscription itself is removed. */
  forget: (subscription: string, owner: string) => Promise<void>;
};

/** The server's code for a write refused by a unique index. */
const DUPLICATE_KEY = 11000;

const cut = (value: string | undefined, most: number) =>
  value == null ? undefined : value.slice(0, most);

export function createEventLogs(mongoose: typeof import('mongoose')): EventLogs {
  const Model = createAgentEventLogModel(mongoose);
  // The unique key is what tells an event already handled apart, so it is built before the
  // first decision even where automatic indexing is off.
  const indexed = createChannelIndexGate(() => [Model]);

  /** The stored form of a draft; nothing longer than the schema keeps. */
  function stored(draft: EventLogDraft) {
    return {
      user: new mongoose.Types.ObjectId(draft.user),
      pair: draft.pair,
      subscription: draft.subscription,
      agentId: draft.agentId,
      connection: draft.connection,
      type: draft.type,
      ...(draft.item != null && { item: draft.item }),
      ...(draft.label != null && { label: cut(draft.label, EVENT_LOG_LABEL_MAX_LENGTH) }),
      ...(draft.url != null && { url: cut(draft.url, EVENT_LOG_URL_MAX_LENGTH) }),
      ...(draft.actor != null && { actor: cut(draft.actor, 256) }),
      ...(draft.occurredAt != null && { occurredAt: draft.occurredAt }),
      at: draft.at,
      expiresAt: draft.expiresAt,
    };
  }

  async function decide(decisions: readonly EventLogDecision[]): Promise<Set<string>> {
    const handled = new Set<string>();
    if (decisions.length === 0) return handled;
    await indexed();
    // What was queued for each event and subscription before, however it was routed: one read
    // for the whole delivery. The subscription's own route (an entry keyed by its pair, which
    // starts a chat or continues the one its group started) is not queued again once anything
    // was; a chat following the item by a watch is not queued again once the subscription's
    // own route was, nor twice, which its own key's entry tells.
    const pairs = Array.from(new Set(decisions.map((decision) => decision.pair)));
    const prior = await runAsSystem(async () =>
      Model.find({ pair: { $in: pairs }, outcome: 'queued' })
        .select('pair key -_id')
        .lean<Array<Pick<EventLogRecord, 'pair' | 'key'>>>(),
    );
    const queued = new Set(prior.map((row) => row.pair));
    const owned = new Set(prior.filter((row) => row.key === row.pair).map((row) => row.pair));
    const open: number[] = [];
    decisions.forEach((decision, index) => {
      if (decision.outcome !== 'pending') return void open.push(index);
      const own = decision.key === decision.pair;
      const done = own ? queued.has(decision.pair) : owned.has(decision.pair);
      if (done) handled.add(decision.key);
      else open.push(index);
    });
    const operations = decisions.map((decision) => {
      const { outcome } = decision;
      const fields =
        outcome === 'pending'
          ? { outcome, mode: decision.mode }
          : {
              outcome,
              reason: decision.reason,
              ...(decision.rule != null && { rule: decision.rule }),
            };
      const unset: Partial<Record<keyof EventLogRecord, 1>> =
        outcome === 'pending' ? { reason: 1, rule: 1, delivery: 1 } : { mode: 1, delivery: 1 };
      return {
        updateOne: {
          // An entry already queued is not matched, so the upsert inserts and the unique key
          // refuses it: that refusal is how an event already handled is told apart.
          filter: { key: decision.key, outcome: { $ne: 'queued' } },
          update: { $set: { ...stored(decision), ...fields }, $unset: unset },
          upsert: true,
        },
      };
    });
    // Ingress has no tenant of its own, so each subscription's entries are written inside its
    // tenant, which stamps them; a tenantless subscription's are written as the system.
    const tenants = new Map<string | null, number[]>();
    for (const index of open) {
      const tenantId = decisions[index].tenantId ?? null;
      tenants.set(tenantId, [...(tenants.get(tenantId) ?? []), index]);
    }
    for (const [tenantId, indexes] of tenants) {
      await within(tenantId, async () => {
        try {
          await tenantSafeBulkWrite(
            Model,
            indexes.map((index) => operations[index]),
            { ordered: false },
          );
        } catch (error) {
          const failed = writeErrors(error);
          if (failed == null) throw error;
          for (const { index, code } of failed) {
            const decision = decisions[indexes[index]];
            if (code !== DUPLICATE_KEY || decision == null) throw error;
            handled.add(decision.key);
          }
        }
      });
    }
    return handled;
  }

  async function recordManual(draft: EventLogDraft, delivery: string): Promise<void> {
    await indexed();
    await within(draft.tenantId ?? null, async () => {
      try {
        await Model.updateOne(
          { key: draft.key, tenantId: draft.tenantId ?? null },
          { $setOnInsert: { ...stored(draft), outcome: 'queued', mode: 'start', delivery } },
          { upsert: true },
        );
      } catch (error) {
        // The same delivery can be reclaimed while an earlier write is in flight.
        if ((error as { code?: number })?.code !== DUPLICATE_KEY) throw error;
      }
    });
  }

  async function settle(settlements: readonly EventLogSettlement[]): Promise<void> {
    if (settlements.length === 0) return;
    // A key names one entry wherever it is, so this is written as the system.
    await runAsSystem(async () => {
      await tenantSafeBulkWrite(
        Model,
        settlements.map((settlement) => {
          const { key, outcome } = settlement;
          if (outcome === 'skipped') {
            // A manual run skipped after it was queued, or an event turned away before it was.
            return {
              updateOne:
                'delivery' in settlement
                  ? {
                      filter: {
                        key,
                        delivery: settlement.delivery,
                        type: MANUAL_SUBSCRIPTION_EVENT,
                        outcome: 'queued',
                      },
                      update: { $set: { outcome } },
                    }
                  : {
                      filter: { key, outcome: 'pending' },
                      update: { $set: { outcome, reason: settlement.reason } },
                    },
            };
          }
          const { delivery, reason, mode } = settlement;
          return {
            updateOne: {
              // Queued takes over from whatever a racing or earlier settlement wrote; anything
              // else settles only an entry still pending.
              filter:
                outcome === 'queued'
                  ? { key, outcome: { $ne: 'queued' } }
                  : { key, outcome: 'pending' },
              update: {
                $set: {
                  outcome,
                  ...(delivery != null && { delivery }),
                  ...(reason != null && { reason }),
                  ...(mode != null && { mode }),
                },
                // A queued run supersedes why an earlier settlement said it was not queued.
                ...(outcome === 'queued' && { $unset: { reason: 1, rule: 1 } }),
              },
            },
          };
        }),
        { ordered: false },
      );
    });
  }

  async function list(
    scope: EventLogScope,
    page: { before?: EventLogCursor; limit: number; connections?: readonly string[] },
  ): Promise<EventLogEntry[]> {
    const { before, connections } = page;
    if (connections?.length === 0) return [];
    const scoped: QueryFilter<EventLogRecord> =
      'tenant' in scope
        ? tenantPartitionFilter('eventLog.list')
        : {
            ...tenantPartitionFilter('eventLog.list'),
            ...(scope.subscription != null && { subscription: scope.subscription }),
            ...(scope.owner != null && { user: scope.owner }),
          };
    // Joined, never spread together: the tenantless partition is itself an `$or`, which the
    // cursor's `$or` would otherwise replace, dropping the tenant out of the read.
    const filter: QueryFilter<EventLogRecord> =
      before == null
        ? scoped
        : {
            $and: [
              scoped,
              { $or: [{ at: { $lt: before.at } }, { at: before.at, key: { $lt: before.key } }] },
            ],
          };
    if (connections != null) filter.connection = { $in: connections };
    const rows = await Model.find(filter)
      .sort({ at: -1, key: -1 })
      .limit(page.limit)
      .select('-_id -tenantId -expiresAt')
      .lean<Array<EventLogRecord>>();
    return rows.map((row) => ({ ...row, user: String(row.user) }));
  }

  async function forget(subscription: string, owner: string): Promise<void> {
    await Model.deleteMany({ subscription, user: owner });
  }

  return { decide, recordManual, settle, list, forget };
}

/** Runs a write inside one tenant, or as the system for a tenantless subscription's entries. */
function within<T>(tenantId: string | null, fn: () => Promise<T>): Promise<T> {
  return tenantId == null ? runAsSystem(fn) : tenantStorage.run({ tenantId }, fn);
}

/** The per-operation errors of an unordered bulk write, or `null` for any other failure. */
function writeErrors(error: unknown): Array<{ index: number; code: number }> | null {
  if (error == null || typeof error !== 'object') return null;
  const listed = (error as { writeErrors?: unknown }).writeErrors;
  if (listed == null) return null;
  const errors = Array.isArray(listed) ? listed : [listed];
  if (errors.length === 0) return null;
  return errors.map(
    (entry: { index?: number; code?: number; err?: { index?: number; code?: number } }) => ({
      index: entry.index ?? entry.err?.index ?? -1,
      code: entry.code ?? entry.err?.code ?? 0,
    }),
  );
}

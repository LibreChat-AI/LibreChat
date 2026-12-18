import { createHmac } from 'node:crypto';
import { usageKinds } from 'librechat-data-provider';
import type {
  ItemUsage,
  UsagePage,
  UsageItem,
  UsageSection,
  UsageRow,
  UsageDays,
  UsageKind,
} from 'librechat-data-provider';
import type { PipelineStage } from 'mongoose';
import type { Catalog } from './usageCatalog';
import { createUsageModel, createUsageCoverageModel } from '~/models/usage';
import { usageCatalog } from './usageCatalog';
import { usagePartition } from './usageScope';

const dayMs = 86_400_000;
const batchSize = 100;

type Item = { tenantId: string | undefined; kind: UsageKind; itemId: string };
type Use = Item & {
  userId: string;
  secret: string;
  at?: Date;
  failed?: boolean;
  retentionDays?: number;
};

type Report = Catalog & { start: Date; end: Date; now: Date; limit: number };
type Detail = Item & ({ days: UsageDays; now?: Date } | Pick<Report, 'start' | 'end' | 'now'>);
type Ranked = Omit<UsageRow, 'name' | 'lastUsed'> & { lastUsed: Date };
function empty(): ItemUsage {
  return { users: 0, uses: 0, failed: 0, lastUsed: null, daily: [] };
}

export interface UsageMethods {
  updateUsageCoverage(
    tenantId: string | undefined,
    at: Date,
    retentionDays: number | null,
  ): Promise<void>;
  getUsageSince(tenantId: string | undefined, now?: Date): Promise<Date | null>;
  resolveUsageItem(input: Catalog & Item & { ownerId?: string }): Promise<UsageItem | null>;
  getUsageComparison(
    input: Report & { page: number; kind?: UsageKind; order?: 'asc' | 'desc' },
  ): Promise<UsagePage>;
  getUsageSections(input: Report): Promise<UsageSection[]>;
  recordItemUsage(input: Use): Promise<void>;
  getItemUsage(input: Detail): Promise<ItemUsage>;
  purgeItemUsage(input: Item): Promise<void>;
}

function identity({ tenantId, kind, itemId }: Item) {
  if (!itemId) throw new Error('Invalid item usage scope');
  return { tenantId: usagePartition(tenantId), kind, itemId };
}

function midnight(at: Date) {
  return new Date(Math.floor(at.getTime() / dayMs) * dayMs);
}

export function createUsageMethods(mongoose: typeof import('mongoose')): UsageMethods {
  const model = createUsageModel(mongoose);
  const coverage = createUsageCoverageModel(mongoose);

  const observed = new Map<string | null, Map<string, Promise<void> | true>>();
  let observedDay = 0;

  async function updateUsageCoverage(
    tenantId: string | undefined,
    at: Date,
    retentionDays: number | null,
  ) {
    const filter = { tenantId: usagePartition(tenantId) };
    if (retentionDays === null) {
      // Only remove the marker. Never create a record while collection is off.
      await coverage.deleteOne(filter);
      observed.delete(filter.tenantId);
      return;
    }
    const previous = await coverage.findOneAndUpdate(
      filter,
      { $min: { retentionDays }, $setOnInsert: { since: at } },
      { upsert: true, returnDocument: 'before' },
    );
    if (!previous) observed.delete(filter.tenantId);
    // Older buckets keep their earlier expiry. After an increase we can
    // guarantee complete windows only from the change forward.
    if (previous && previous.retentionDays < retentionDays) {
      await coverage.updateOne(filter, { $max: { since: at, retentionDays } });
    }
  }

  async function getUsageSince(tenantId: string | undefined, now = new Date()) {
    const row = await coverage
      .findOne({ tenantId: usagePartition(tenantId) })
      .read('primary')
      .lean();
    if (!row) return null;
    // The viewer may retain activity longer than the deployment. Only days
    // inside both the collection interval and the tenant TTL are complete.
    const today = midnight(now).getTime();
    let first = today - (row.retentionDays - 1) * dayMs;
    // A shorter actor TTL can leave gaps after expiry. Bound the potential
    // loss by the last day that TTL was actually used, even after a restart.
    for (const [days, window] of Object.entries(row.windows ?? {})) {
      const expired = today - Number(days) * dayMs;
      if (expired >= window.first.getTime()) {
        first = Math.max(first, Math.min(expired, window.last.getTime()) + dayMs);
      }
    }
    return new Date(Math.max(first, row.since.getTime()));
  }
  const { resolveUsageItem, names, liveStages } = usageCatalog(mongoose);

  // Coalesce shorter policies by tenant and UTC day, never by actor. The
  // default TTL needs no extra write. Only deployment changes create coverage.
  async function noteRetention(tenantId: string | null, days: number, day: Date) {
    const today = midnight(new Date()).getTime();
    if (today !== observedDay) {
      observed.clear();
      observedDay = today;
    }
    const policies = observed.get(tenantId) ?? new Map<string, Promise<void> | true>();
    observed.set(tenantId, policies);
    const key = days + ':' + day.getTime();
    const existing = policies.get(key);
    if (existing === true) return;
    if (existing) return existing;
    const pending = coverage
      .updateOne(
        { tenantId },
        {
          $min: { [`windows.${days}.first`]: day },
          $max: { [`windows.${days}.last`]: day },
        },
      )
      .then((result) => {
        if (result.matchedCount) policies.set(key, true);
        else policies.delete(key);
      })
      .catch((error) => {
        policies.delete(key);
        throw error;
      });
    policies.set(key, pending);
    return pending;
  }

  async function recordItemUsage(input: Use) {
    const { userId, secret, at = new Date(), failed = false, retentionDays = 90 } = input;
    if (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 90) {
      throw new RangeError('Invalid usage retention');
    }
    if (!secret || !userId) {
      throw new Error('Missing item usage identity');
    }
    const item = identity(input);
    const key = createHmac('sha256', secret)
      .update(JSON.stringify(['librechat:usage:v1', item.tenantId]))
      .digest();
    const actor = createHmac('sha256', key).update(userId).digest('hex');
    const day = midnight(at);
    if (retentionDays < 90) await noteRetention(item.tenantId, retentionDays, day);
    await model.updateOne(
      { ...item, day, actor },
      {
        $inc: { uses: 1, failed: Number(failed) },
        $max: { lastUsed: at },
        // A change of policy can shorten a live bucket but never extend its lifetime.
        $min: { expiresAt: new Date(day.getTime() + retentionDays * dayMs) },
      },
      { upsert: true },
    );
  }

  async function getItemUsage(input: Detail): Promise<ItemUsage> {
    const now = input.now ?? new Date();
    const end = midnight(now).getTime() + dayMs;
    const day =
      'days' in input
        ? { $gte: new Date(end - input.days * dayMs), $lt: new Date(end) }
        : { $gte: input.start, $lt: input.end };
    return series({ ...identity(input), day, expiresAt: { $gt: now } }, false);
  }

  async function series(
    match: Record<string, unknown>,
    acrossItems: boolean,
    stages: PipelineStage[] = [],
  ) {
    // Each account contributes at most one row per day. Count it on its first
    // active day in this window so the series and totals come from one read.
    const rows = await model.aggregate<{
      _id: Date;
      users: number;
      uses: number;
      failed: number;
      lastUsed: Date;
    }>(
      [
        { $match: match },
        ...stages,
        ...(acrossItems
          ? [
              {
                $group: {
                  _id: { actor: '$actor', day: '$day' },
                  uses: { $sum: '$uses' },
                  failed: { $sum: '$failed' },
                  lastUsed: { $max: '$lastUsed' },
                },
              },
              {
                $project: { actor: '$_id.actor', day: '$_id.day', uses: 1, failed: 1, lastUsed: 1 },
              },
            ]
          : []),
        {
          $group: {
            _id: '$actor',
            first: { $min: '$day' },
            days: {
              $push: { day: '$day', uses: '$uses', failed: '$failed', lastUsed: '$lastUsed' },
            },
          },
        },
        { $unwind: '$days' },
        {
          $group: {
            _id: '$days.day',
            users: { $sum: { $cond: [{ $eq: ['$first', '$days.day'] }, 1, 0] } },
            uses: { $sum: '$days.uses' },
            failed: { $sum: '$days.failed' },
            lastUsed: { $max: '$days.lastUsed' },
          },
        },
        { $sort: { _id: 1 } },
      ],
      { allowDiskUse: true },
    );
    const result = empty();
    for (const { _id, users, uses, failed, lastUsed } of rows) {
      result.users += users;
      result.uses += uses;
      result.failed += failed;
      result.lastUsed = lastUsed.toISOString();
      result.daily.push({ date: _id.toISOString().slice(0, 10), uses, failed });
    }
    return result;
  }

  function ranked(scope: Report, kind?: UsageKind, order: 1 | -1 = -1) {
    const { start, end, now } = scope;
    if (!(start < end) || end.getTime() - start.getTime() > 90 * dayMs) {
      throw new RangeError('Invalid usage period');
    }
    return model
      .aggregate<Ranked>(
        [
          {
            $match: {
              tenantId: usagePartition(scope.tenantId),
              ...(kind && { kind }),
              day: { $gte: start, $lt: end },
              expiresAt: { $gt: now },
            },
          },
          {
            $group: {
              _id: { kind: '$kind', itemId: '$itemId', actor: '$actor' },
              uses: { $sum: '$uses' },
              failed: { $sum: '$failed' },
              lastUsed: { $max: '$lastUsed' },
            },
          },
          {
            $group: {
              _id: { kind: '$_id.kind', itemId: '$_id.itemId' },
              users: { $sum: 1 },
              uses: { $sum: '$uses' },
              failed: { $sum: '$failed' },
              lastUsed: { $max: '$lastUsed' },
            },
          },
          {
            $project: {
              _id: 0,
              kind: '$_id.kind',
              itemId: '$_id.itemId',
              uses: 1,
              users: 1,
              failed: 1,
              lastUsed: 1,
            },
          },
          { $sort: { uses: order, kind: 1, itemId: 1 } },
        ],
        { allowDiskUse: true },
      )
      .cursor({ batchSize });
  }

  /** Resolve names in bounded batches before pagination. A missing item
   * consumes no page slot, and only the requested page is kept in memory. */
  async function* live(scope: Report, kind?: UsageKind, order?: 1 | -1) {
    async function* resolve(batch: Ranked[]) {
      const current = await names(scope, batch);
      for (const row of batch) {
        const name = current.get(row.kind + ':' + row.itemId);
        if (name != null) yield { ...row, name, lastUsed: row.lastUsed.toISOString() };
      }
    }
    const cursor = ranked(scope, kind, order);
    let batch: Ranked[] = [];
    try {
      for await (const row of cursor) {
        batch.push(row);
        if (batch.length === batchSize) {
          yield* resolve(batch);
          batch = [];
        }
      }
      if (batch.length) yield* resolve(batch);
    } finally {
      await cursor.close();
    }
  }

  async function getUsageComparison(
    input: Report & { page: number; kind?: UsageKind; order?: 'asc' | 'desc' },
  ): Promise<UsagePage> {
    const items: UsageRow[] = [];
    const { page, limit } = input;
    let skip = (page - 1) * limit;
    for await (const row of live(input, input.kind, input.order === 'asc' ? 1 : -1)) {
      if (skip-- > 0) continue;
      if (items.length === limit) return { items, page, hasMore: true };
      items.push(row);
    }
    return { items, page, hasMore: false };
  }

  async function getUsageSections(input: Report): Promise<UsageSection[]> {
    const groups = new Map(
      usageKinds.map((kind) => [kind, { ids: new Array<string>(), items: new Array<UsageRow>() }]),
    );
    for await (const row of live(input)) {
      const group = groups.get(row.kind)!;
      // One extra id selects the database join for larger catalogs.
      if (group.ids.length <= batchSize) group.ids.push(row.itemId);
      if (group.items.length < input.limit) group.items.push(row);
    }
    return Promise.all(
      usageKinds.map(async (kind) => {
        const { ids, items } = groups.get(kind)!;
        const join = ids.length > batchSize;
        const totals = ids.length
          ? await series(
              {
                tenantId: usagePartition(input.tenantId),
                kind,
                ...(!join && { itemId: { $in: ids } }),
                day: { $gte: input.start, $lt: input.end },
                expiresAt: { $gt: input.now },
              },
              true,
              join ? liveStages(input, kind) : [],
            )
          : empty();
        return { kind, items, ...totals };
      }),
    );
  }

  async function purgeItemUsage(input: Item) {
    await model.deleteMany(identity(input));
  }

  return {
    updateUsageCoverage,
    getUsageSince,
    resolveUsageItem,
    getUsageComparison,
    getUsageSections,
    recordItemUsage,
    getItemUsage,
    purgeItemUsage,
  };
}

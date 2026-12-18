import { createHmac } from 'node:crypto';
import type { ItemUsage, UsageDays, UsageKind } from 'librechat-data-provider';
import { resolveTenantScope, tenantPartition } from '~/tenant/policy';
import { createUsageModel } from '~/models/usage';

const dayMs = 86_400_000;

type Item = { tenantId: string | undefined; kind: UsageKind; itemId: string };
type Use = Item & {
  userId: string;
  secret: string;
  at?: Date;
  failed?: boolean;
  retentionDays?: number;
};

export interface UsageMethods {
  recordItemUsage(input: Use): Promise<void>;
  getItemUsage(input: Item & { days: UsageDays; now?: Date }): Promise<ItemUsage>;
  purgeItemUsage(input: Item): Promise<void>;
}

function identity({ tenantId, kind, itemId }: Item) {
  const active = tenantPartition(resolveTenantScope('Item usage'));
  if ((active != null && active !== tenantId) || !itemId || tenantId === '') {
    throw new Error('Invalid item usage scope');
  }
  return { tenantId: tenantId ?? null, kind, itemId };
}

function midnight(at: Date) {
  return new Date(Math.floor(at.getTime() / dayMs) * dayMs);
}

export function createUsageMethods(mongoose: typeof import('mongoose')): UsageMethods {
  const model = createUsageModel(mongoose);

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

  async function getItemUsage(input: Item & { days: UsageDays; now?: Date }): Promise<ItemUsage> {
    const now = input.now ?? new Date();
    const end = midnight(now).getTime() + dayMs;
    const day = { $gte: new Date(end - input.days * dayMs), $lt: new Date(end) };
    // Each account contributes at most one row per day. Count it on its first
    // active day in this window so the series and totals come from one read.
    const rows = await model.aggregate<{
      _id: Date;
      users: number;
      uses: number;
      failed: number;
      lastUsed: Date;
    }>([
      { $match: { ...identity(input), day, expiresAt: { $gt: now } } },
      {
        $group: {
          _id: '$actor',
          first: { $min: '$day' },
          days: { $push: { day: '$day', uses: '$uses', failed: '$failed', lastUsed: '$lastUsed' } },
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
    ]);
    const result: ItemUsage = { users: 0, uses: 0, failed: 0, lastUsed: null, daily: [] };
    for (const { _id, users, uses, failed, lastUsed } of rows) {
      result.users += users;
      result.uses += uses;
      result.failed += failed;
      result.lastUsed = lastUsed.toISOString();
      result.daily.push({ date: _id.toISOString().slice(0, 10), uses, failed });
    }
    return result;
  }

  async function purgeItemUsage(input: Item) {
    await model.deleteMany(identity(input));
  }

  return { recordItemUsage, getItemUsage, purgeItemUsage };
}

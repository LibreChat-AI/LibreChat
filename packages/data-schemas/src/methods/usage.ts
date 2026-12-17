import { createHmac } from 'node:crypto';
import type { ItemUsage, UsageDays, UsageKind } from 'librechat-data-provider';
import { resolveTenantScope, tenantPartition } from '~/tenant/policy';
import { createUsageModel } from '~/models/usage';

const dayMs = 86_400_000;

type Item = { tenantId: string | undefined; kind: UsageKind; itemId: string };
type Use = Item & { userId: string; secret: string; at?: Date; failed?: boolean };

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
    const { userId, secret, at = new Date(), failed = false } = input;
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
        $setOnInsert: { expiresAt: new Date(day.getTime() + 90 * dayMs) },
      },
      { upsert: true },
    );
  }

  async function getItemUsage(input: Item & { days: UsageDays; now?: Date }): Promise<ItemUsage> {
    const now = input.now ?? new Date();
    const end = midnight(now).getTime() + dayMs;
    const day = { $gte: new Date(end - input.days * dayMs), $lt: new Date(end) };
    const [result] = await model.aggregate<{
      daily: ItemUsage['daily'];
      users: { count: number }[];
      totals: { uses: number; failed: number; lastUsed: Date }[];
    }>([
      { $match: { ...identity(input), day } },
      {
        $facet: {
          users: [{ $group: { _id: '$actor' } }, { $count: 'count' }],
          totals: [
            {
              $group: {
                _id: null,
                uses: { $sum: '$uses' },
                failed: { $sum: '$failed' },
                lastUsed: { $max: '$lastUsed' },
              },
            },
          ],
          daily: [
            { $group: { _id: '$day', uses: { $sum: '$uses' }, failed: { $sum: '$failed' } } },
            { $sort: { _id: 1 } },
            {
              $project: {
                _id: 0,
                date: { $dateToString: { date: '$_id', format: '%Y-%m-%d' } },
                uses: 1,
                failed: 1,
              },
            },
          ],
        },
      },
    ]);
    const totals = result.totals[0];
    return {
      users: result.users[0]?.count ?? 0,
      uses: totals?.uses ?? 0,
      failed: totals?.failed ?? 0,
      lastUsed: totals?.lastUsed.toISOString() ?? null,
      daily: result.daily,
    };
  }

  async function purgeItemUsage(input: Item) {
    await model.deleteMany(identity(input));
  }

  return { recordItemUsage, getItemUsage, purgeItemUsage };
}

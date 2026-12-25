import { toolCauses } from 'librechat-data-provider';
import type { ToolResults, ToolResultsPage, ToolResultsParams } from 'librechat-data-provider';
import type { createUsageModel } from '~/models/usage';
import { usagePartition } from './usageScope';

/** Below this many calls a share says little, so such tools come last when sorted by it. */
const FEW = 20;

export type ToolReport = Required<Pick<ToolResultsParams, 'page' | 'order'>> & {
  tenantId: string | undefined;
  start: Date;
  end: Date;
  now: Date;
  limit: number;
};

const sums = Object.fromEntries(
  ['uses', ...toolCauses].map((field) => [field, { $sum: '$' + field }]),
);

/** The tools with calls in the period, those that most often gave no result first. */
export async function rankTools(
  model: ReturnType<typeof createUsageModel>,
  { tenantId, start, end, now, limit, page, order }: ToolReport,
): Promise<Omit<ToolResultsPage, 'partial'>> {
  const rows = await model.aggregate<ToolResults>(
    [
      {
        $match: {
          tenantId: usagePartition(tenantId),
          kind: 'tool',
          day: { $gte: start, $lt: end },
          expiresAt: { $gt: now },
        },
      },
      { $group: { _id: { name: '$itemId', actor: '$actor' }, ...sums } },
      { $group: { _id: '$_id.name', users: { $sum: 1 }, ...sums } },
      { $set: { missed: { $add: ['$failed', '$timeout', '$empty', '$unstarted'] } } },
      {
        $set: {
          few: { $lt: ['$uses', FEW] },
          share: { $divide: ['$missed', { $max: ['$uses', '$missed', 1] }] },
        },
      },
      {
        $sort:
          order === 'share'
            ? { few: 1, share: -1, missed: -1, uses: -1, _id: 1 }
            : { missed: -1, uses: -1, _id: 1 },
      },
      { $skip: (page - 1) * limit },
      { $limit: limit + 1 },
      { $set: { name: '$_id' } },
      { $unset: ['_id', 'missed', 'few', 'share'] },
    ],
    { allowDiskUse: true },
  );
  return { items: rows.slice(0, limit), page, hasMore: rows.length > limit };
}

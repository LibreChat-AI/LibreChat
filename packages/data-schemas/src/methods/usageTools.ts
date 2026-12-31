import { toolCauses } from 'librechat-data-provider';
import type { ToolResults, ToolResultsPage, ToolResultsParams } from 'librechat-data-provider';
import type { createUsageModel } from '~/models/usage';
import { usagePartition } from './usageScope';
import { agentCalls } from './usageCalls';

/** Below this many calls a share says little, so such tools come last when sorted by it. */
const FEW = 20;

export type ToolReport = Required<Pick<ToolResultsParams, 'page' | 'order'>> & {
  tenantId: string | undefined;
  agentId?: string;
  start: Date;
  end: Date;
  now: Date;
  limit: number;
};

const counts = ['uses', ...toolCauses];
const sums = Object.fromEntries(counts.map((field) => [field, { $sum: '$' + field }]));
const shown = Object.fromEntries(['users', ...counts].map((field) => [field, 1]));

/** The tools with calls in the period, those that most often gave no result first. */
export async function rankTools(
  model: ReturnType<typeof createUsageModel>,
  { tenantId, start, end, now, limit, page, order, agentId }: ToolReport,
): Promise<Omit<ToolResultsPage, 'partial'>> {
  const rows = await model.aggregate<ToolResults>(
    [
      {
        $match: {
          tenantId: usagePartition(tenantId),
          kind: agentId ? 'call' : 'tool',
          ...(agentId && agentCalls(agentId)),
          day: { $gte: start, $lt: end },
          expiresAt: { $gt: now },
        },
      },
      ...(agentId
        ? [
            {
              $group: {
                _id: { $substrBytes: ['$itemId', Buffer.byteLength(agentId + '/'), -1] },
                ...sums,
              },
            },
            { $addFields: { users: null } },
          ]
        : [
            { $group: { _id: { name: '$itemId', actor: '$actor' }, ...sums } },
            { $group: { _id: '$_id.name', users: { $sum: 1 }, ...sums } },
          ]),
      { $addFields: { missed: { $add: ['$failed', '$timeout', '$empty', '$unstarted'] } } },
      {
        $addFields: {
          few: { $lt: ['$uses', FEW] },
          // A background call that ended in this period may have been counted in the one before.
          share: {
            $cond: [{ $gt: ['$uses', '$missed'] }, { $divide: ['$missed', '$uses'] }, 1],
          },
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
      { $project: { _id: 0, name: '$_id', ...shown } },
    ],
    { allowDiskUse: true },
  );
  return { items: rows.slice(0, limit), page, hasMore: rows.length > limit };
}

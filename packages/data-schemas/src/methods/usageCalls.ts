import { Constants, OTHER_TOOLS, toolDoubts, toolFaults } from 'librechat-data-provider';
import type { ToolDoubt, ToolFault } from 'librechat-data-provider';
import type { createUsageModel } from '~/models/usage';
import { usagePartition } from './usageScope';

export type MissField = 'timeout' | 'unstarted' | ToolFault | ToolDoubt;
const missFields: readonly MissField[] = ['timeout', 'unstarted', ...toolFaults, ...toolDoubts];

/** In binary order the next character after slash is 0. Match the entire id and separator.
 * Delegation outcomes can describe a child the viewer cannot inspect. */
export function agentCalls(agentId: string): {
  itemId: { $gte: string; $lt: string; $ne: string };
} {
  return {
    itemId: { $gte: agentId + '/', $lt: agentId + '0', $ne: agentId + '/' + Constants.SUBAGENT },
  };
}

/** Use the same key before either report groups, sorts or pages the calls. */
export function callName(
  agentId: string,
  selection?: CallScope['selection'],
): Record<string, object> {
  const name = { $substrBytes: ['$itemId', Buffer.byteLength(agentId + '/'), -1] };
  if (!selection) return name;
  const exact = { $in: [name, { $literal: selection.names }] };
  if (!selection.servers.length) return { $cond: [exact, name, OTHER_TOOLS] };
  // Match the entire suffix after the first delimiter. A longer server name
  // ending in a saved name must not count as that server.
  const delimiter = Constants.mcp_delimiter;
  const index = { $indexOfBytes: [name, delimiter] };
  const server = {
    $cond: [
      { $gt: [index, 0] },
      { $substrBytes: [name, { $add: [index, delimiter.length] }, -1] },
      '',
    ],
  };
  return {
    $cond: [
      { $or: [exact, { $in: [server, { $literal: selection.servers }] }] },
      name,
      OTHER_TOOLS,
    ],
  };
}

export type CallScope = {
  selection?: { names: string[]; servers: string[] };
  agentId?: string;
  tenantId: string | undefined;
  start: Date;
  end: Date;
  now: Date;
};

/** The calls of one tool by one agent in a period. */
export type CallGroup = {
  /** Empty for the calls of chats without a saved agent. */
  agentId: string;
  tool: string;
  uses: number;
  rated: number;
  /** The first day with a call, or null when only background calls of an earlier period ended. */
  first: Date | null;
  misses: { field: MissField; count: number; days: Date[] }[];
};

type Sums = Pick<CallGroup, 'uses' | 'rated' | 'first'> & { _id: string } & Record<
    MissField,
    number
  > &
  Record<`${MissField}_days`, (Date | null)[]>;

const sums = Object.fromEntries(
  ['uses', 'rated', ...missFields].map((field) => [field, { $sum: '$' + field }]),
);
/** The day of a row that has any of the counted field. */
const dayOf = (field: string) => ({ $cond: [{ $gt: ['$' + field, 0] }, '$day', null] });
const days = Object.fromEntries(
  missFields.map((field) => [field + '_days', { $addToSet: dayOf(field) }]),
);

/** The calls of a period by agent and tool, with the days on which each kind of miss happened. */
export async function groupCalls(
  model: ReturnType<typeof createUsageModel>,
  { tenantId, start, end, now, agentId, selection }: CallScope,
): Promise<CallGroup[]> {
  const rows = await model.aggregate<Sums>(
    [
      {
        $match: {
          tenantId: usagePartition(tenantId),
          kind: 'call',
          ...(agentId && agentCalls(agentId)),
          day: { $gte: start, $lt: end },
          expiresAt: { $gt: now },
        },
      },
      {
        $group: {
          _id: agentId ? callName(agentId, selection) : '$itemId',
          first: { $min: dayOf('uses') },
          ...sums,
          ...days,
        },
      },
    ],
    { allowDiskUse: true },
  );
  return rows.map(({ _id, uses, rated, first, ...row }) => {
    const slash = agentId ? -1 : _id.indexOf('/');
    return {
      agentId: agentId ?? _id.slice(0, slash),
      tool: _id.slice(slash + 1),
      uses,
      rated,
      first,
      misses: missFields
        .filter((field) => row[field] > 0)
        .map((field) => ({
          field,
          count: row[field],
          days: row[`${field}_days`].filter((day) => day != null),
        })),
    };
  });
}

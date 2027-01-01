import {
  INSIGHTS_MAX_RANGE_DAYS,
  INSIGHTS_SEARCH_MAX_LENGTH,
  INSIGHTS_SEARCH_MIN_LENGTH,
} from 'librechat-data-provider';
import type {
  InsightsScope,
  TInsightsAgent,
  TInsightsPoint,
  TInsightsModel,
  TInsightsParams,
  TInsightsSummary,
  TInsightsResponse,
  TInsightsChurnedUser,
  TInsightsConversation,
  TInsightsConversationsParams,
  TInsightsConversationsResponse,
} from 'librechat-data-provider';
import type { Model, PipelineStage } from 'mongoose';
import type { IConversation, IMessage, IUser } from '~/types';
import type { ITransaction } from '~/schema/transaction';
import { SUBAGENT_THREAD_ID_PATTERN } from '~/utils/subagentThreadId';

type Scoped = {
  tenantId?: string;
  agents?: TInsightsAgent[];
  /** Rows in each ranking, from `interface.insights.limit`. */
  limit?: number;
};

export type InsightsOptions = TInsightsParams & Scoped;
export type InsightsConversationsOptions = TInsightsConversationsParams & Scoped;

export type InsightsMethods = {
  getInsights: (options?: InsightsOptions) => Promise<TInsightsResponse>;
  getInsightsConversations: (
    options?: InsightsConversationsOptions,
  ) => Promise<TInsightsConversationsResponse>;
};

type CountResult = { total: number };
/** A bucket of the timeline, keyed `2026-12-08` or `2026-12-08T14`, and the window it is in:
 *  a zone with a half-hour offset can split one key across the two windows. */
type BucketRow = { _id: { date: string; current: boolean } };
type ConversationBucket = BucketRow & { conversations: number };
type MessageBucket = BucketRow & { users: number; messages: number; totalTokens: number };
type PersonRow = {
  _id: string;
  current: number;
  previous: number;
  messages: number;
  conversations: Array<string | null>;
};
/** Weekday (1 is Sunday) and hour, as `$dateToString` writes `%w-%H`. */
type HeatmapCell = { _id: string; messages: number };
type ResponseModel = {
  _id: string | null;
  messages: number;
  totalTokens: number;
  errors: number;
  positive: number;
  negative: number;
};
type UserActivity = { _id: string; messages: number; conversations: number };
type EndpointCount = { _id: string | null; conversations: number };
type AgentCount = { _id: string; conversations: number; users: number };
type SpendRow = {
  buckets?: {
    date: string | null;
    tokens: number;
    answer: BucketRow['_id'] | null;
    overlap: number;
  }[];
  _id: { model: string | null; current: boolean };
  promptTokens: number;
  completionTokens: number;
  cost: number;
  calls: number;
};
type RecentConversation = {
  conversationId: string;
  title?: string;
  agentId?: string;
  endpoint?: string;
  model?: string;
  date: Date;
  userId: string;
};
type ChurnedUserActivity = { _id: string; lastSeen: Date };
type ChurnedUserSummary = {
  _id: string;
  messages: number;
  conversations: number;
  firstSeen: Date;
};
type ConversationOwner = { conversationId: string; userId: string };
type ConversationMessageSummary = {
  _id: ConversationOwner;
  messages: number;
  totalTokens: number;
};
type FirstMessage = { _id: ConversationOwner; text: string };
type UserSummary = {
  _id: { toString(): string };
  name?: string;
  username?: string;
  email?: string;
};

const rangeDays = { '24h': 1, '7d': 7, '30d': 30 };
const defaultRange = '7d';
const churnedUserWindowDays = 28;
const hourMs = 60 * 60 * 1000;
const dayMs = 24 * hourMs;
/** Transactions record spend in credits, one million to the US dollar. */
const creditsPerDollar = 1_000_000;
/** Rows in each ranking when the deployment sets none, and the most it may ask for. */
const defaultLimit = 8;
/** How many conversations without message ids one message query checks at a time. */
const recoveryBatch = 1000;
const maxLimit = 50;

function tenantMatch(tenantId?: string) {
  return tenantId ? { tenantId } : { tenantId: { $exists: false } };
}

function joinedTenantMatch(tenantId?: string) {
  return tenantId
    ? { 'insightsConversation.tenantId': tenantId }
    : { 'insightsConversation.tenantId': { $exists: false } };
}

function validTimeZone(timeZone?: string) {
  if (!timeZone) return 'UTC';
  try {
    new Intl.DateTimeFormat('en', { timeZone }).format();
    return timeZone;
  } catch {
    return 'UTC';
  }
}

function dateKey(date: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat('en', {
    day: '2-digit',
    month: '2-digit',
    timeZone,
    year: 'numeric',
  }).formatToParts(date);
  const values = new Map(parts.map((part) => [part.type, part.value]));
  return `${values.get('year')}-${values.get('month')}-${values.get('day')}`;
}

function dateKeyValue(key: string) {
  const [year, month, day] = key.split('-').map(Number);
  return Date.UTC(year, month - 1, day);
}

function addCalendarDaysToKey(key: string, days: number) {
  const date = new Date(dateKeyValue(key));
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function calendarDayDifference(startKey: string, endKey: string) {
  return Math.round((dateKeyValue(endKey) - dateKeyValue(startKey)) / dayMs);
}

function startOfZonedDate(key: string, timeZone: string) {
  const target = dateKeyValue(key);
  let instant = target;
  const formatter = new Intl.DateTimeFormat('en', {
    day: '2-digit',
    hour: '2-digit',
    hourCycle: 'h23',
    minute: '2-digit',
    month: '2-digit',
    second: '2-digit',
    timeZone,
    year: 'numeric',
  });

  for (let iteration = 0; iteration < 2; iteration += 1) {
    const parts = new Map(
      formatter.formatToParts(new Date(instant)).map((part) => [part.type, part.value]),
    );
    const rendered = Date.UTC(
      Number(parts.get('year')),
      Number(parts.get('month')) - 1,
      Number(parts.get('day')),
      Number(parts.get('hour')),
      Number(parts.get('minute')),
      Number(parts.get('second')),
    );
    instant += target - rendered;
  }
  return new Date(instant);
}

function resolveRange(options: InsightsOptions) {
  const now = new Date();
  const range = options.range ?? defaultRange;

  if (range === 'custom' && options.fromTimestamp && options.toTimestamp) {
    const customFrom = new Date(options.fromTimestamp);
    const customTo = new Date(options.toTimestamp);
    if (Number.isFinite(customFrom.getTime()) && Number.isFinite(customTo.getTime())) {
      const [start, end] = customFrom <= customTo ? [customFrom, customTo] : [customTo, customFrom];
      const timeZone = validTimeZone(options.timeZone);
      const startKey = dateKey(start, timeZone);
      const endKey = dateKey(end, timeZone);
      if (calendarDayDifference(startKey, endKey) < INSIGHTS_MAX_RANGE_DAYS) {
        return { from: start, to: end };
      }
      const firstAllowedKey = addCalendarDaysToKey(endKey, -(INSIGHTS_MAX_RANGE_DAYS - 1));
      return { from: startOfZonedDate(firstAllowedKey, timeZone), to: end };
    }
  }

  const days = rangeDays[range as keyof typeof rangeDays] ?? rangeDays[defaultRange];
  if (days === 1) {
    /** Whole hours, the current one included, so no hour straddles the two windows. */
    const hour = Math.floor(now.getTime() / hourMs) * hourMs;
    return { from: new Date(hour - 23 * hourMs), to: now };
  }
  /** Whole calendar days, today included, so the first day of the chart is not a sliver. */
  const timeZone = validTimeZone(options.timeZone);
  const firstKey = addCalendarDaysToKey(dateKey(now, timeZone), -(days - 1));
  return { from: startOfZonedDate(firstKey, timeZone), to: now };
}

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.trim() !== '';
const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const conversationOwnerKey = ({ conversationId, userId }: ConversationOwner): string =>
  JSON.stringify([conversationId, userId]);
const conversationOwnerMatch = ({ conversationId, userId }: ConversationOwner) => ({
  conversationId,
  user: userId,
});

function conversationScope(match: Record<string, unknown>, agentIds: string[]): PipelineStage[] {
  return [
    {
      $match: {
        ...match,
        $or: [
          { initial_agent_id: { $in: agentIds } },
          { initial_agent_id: { $exists: false }, agent_id: { $in: agentIds } },
        ],
      },
    },
    { $addFields: { insightsAgentId: { $ifNull: ['$initial_agent_id', '$agent_id'] } } },
  ];
}

function messageScope(
  match: Record<string, unknown>,
  agentIds: string[],
  tenantId?: string,
): PipelineStage[] {
  const attributedMatch =
    match.isCreatedByUser === true
      ? match
      : {
          $and: [
            match,
            {
              $or: [
                { isCreatedByUser: true },
                { isCreatedByUser: { $ne: true }, model: { $in: agentIds } },
              ],
            },
          ],
        };
  return [
    { $match: attributedMatch },
    {
      $lookup: {
        from: 'conversations',
        localField: 'conversationId',
        foreignField: 'conversationId',
        as: 'insightsConversation',
      },
    },
    { $unwind: '$insightsConversation' },
    {
      $addFields: {
        insightsOwnerMatches: { $eq: ['$user', '$insightsConversation.user'] },
      },
    },
    {
      $match: {
        ...joinedTenantMatch(tenantId),
        'insightsConversation.isTemporary': { $ne: true },
        'insightsConversation.subagentThread': { $exists: false },
        'insightsConversation.user': { $nin: [null, ''] },
        insightsOwnerMatches: true,
        $or: [
          { isCreatedByUser: true, 'insightsConversation.initial_agent_id': { $in: agentIds } },
          {
            isCreatedByUser: true,
            'insightsConversation.initial_agent_id': { $exists: false },
            'insightsConversation.agent_id': { $in: agentIds },
          },
          {
            isCreatedByUser: { $ne: true },
            model: { $in: agentIds },
            $or: [
              {
                'insightsConversation.initial_agent_id': {
                  $exists: true,
                  $nin: [null, ''],
                },
              },
              {
                'insightsConversation.initial_agent_id': { $exists: false },
                'insightsConversation.agent_id': { $exists: true, $nin: [null, ''] },
              },
            ],
          },
        ],
      },
    },
  ];
}

function scopedConversations(
  match: Record<string, unknown>,
  scope: InsightsScope,
  agentIds: string[],
): PipelineStage[] {
  if (scope === 'agents') {
    return conversationScope(match, agentIds);
  }
  return [
    { $match: match },
    { $addFields: { insightsAgentId: { $ifNull: ['$initial_agent_id', '$agent_id'] } } },
  ];
}

function scopedMessages(
  match: Record<string, unknown>,
  scope: InsightsScope,
  agentIds: string[],
  tenantId?: string,
): PipelineStage[] {
  return scope === 'agents' ? messageScope(match, agentIds, tenantId) : [{ $match: match }];
}

/** Keep the root's complete bill, including legacy charges. A tagged executor can also
 * see its share. Match either once, after checking conversation ownership and tenant. */
function scopedTransactions(
  match: Record<string, unknown>,
  scope: InsightsScope,
  agentIds: string[],
  tenantId?: string,
): PipelineStage[] {
  if (scope !== 'agents') {
    return [{ $match: match }];
  }
  return [
    { $match: { ...match, conversationId: { $nin: [null, ''] } } },
    {
      $lookup: {
        from: 'conversations',
        localField: 'conversationId',
        foreignField: 'conversationId',
        as: 'insightsConversation',
      },
    },
    { $unwind: '$insightsConversation' },
    {
      $addFields: {
        insightsOwnerMatches: {
          $eq: [
            { $convert: { input: '$user', to: 'string', onError: null, onNull: null } },
            '$insightsConversation.user',
          ],
        },
      },
    },
    {
      $match: {
        ...joinedTenantMatch(tenantId),
        insightsOwnerMatches: true,
        'insightsConversation.isTemporary': { $ne: true },
        $or: [
          { agentId: { $in: agentIds } },
          { 'insightsConversation.initial_agent_id': { $in: agentIds } },
          {
            'insightsConversation.initial_agent_id': { $exists: false },
            'insightsConversation.agent_id': { $in: agentIds },
          },
        ],
      },
    },
  ];
}

/** Collapse ordinary spend by model before looking up answers. A single response can
 * span multiple billed calls or models, so deduct its visible tokens only once. */
function spendStages(
  scope: InsightsScope,
  agentIds: string[],
  from: Date,
  to: Date,
  previousFrom: Date,
  bucket: 'hour' | 'day',
  timeZone: string,
): PipelineStage[] {
  const selected = scope === 'agents';
  const root = {
    $ifNull: ['$insightsConversation.initial_agent_id', '$insightsConversation.agent_id'],
  };
  const delegated = { $not: [{ $in: [root, agentIds] }] };
  const amount = { $abs: { $ifNull: ['$rawAmount', 0] } };
  const completion = { $eq: ['$tokenType', 'completion'] };
  const current = { $gte: ['$createdAt', from] };
  const response = {
    $cond: [
      {
        $and: [
          delegated,
          completion,
          { $ne: [{ $ifNull: ['$messageId', ''] }, ''] },
          { $ne: [{ $ifNull: [root, ''] }, ''] },
          { $eq: [{ $ifNull: ['$insightsConversation.subagentThread', null] }, null] },
        ],
      },
      {
        messageId: '$messageId',
        user: '$insightsConversation.user',
        tenant: '$tenantId',
        conversation: '$conversationId',
        agent: '$agentId',
      },
      null,
    ],
  };
  const totals: PipelineStage = {
    $group: {
      _id: {
        model: '$model',
        current,
        ...(selected && {
          response,
          date: { $cond: [delegated, bucketExpression(bucket, timeZone), null] },
        }),
      },
      ...(selected && { delegated: { $sum: { $cond: [delegated, amount, 0] } } }),
      promptTokens: { $sum: { $cond: [completion, 0, amount] } },
      completionTokens: { $sum: { $cond: [completion, amount, 0] } },
      cost: { $sum: { $abs: { $ifNull: ['$tokenValue', 0] } } },
      calls: sumWhen(completion),
    },
  };
  if (!selected) return [totals];
  return [
    totals,
    {
      $group: {
        _id: { $ifNull: ['$_id.response', '$_id'] },
        charges: { $push: '$$ROOT' },
        delegated: { $sum: '$delegated' },
      },
    },
    { $addFields: { response: { $ifNull: ['$_id.messageId', false] } } },
    {
      $lookup: {
        from: 'messages',
        localField: 'response',
        foreignField: 'messageId',
        as: 'answers',
      },
    },
    {
      $addFields: {
        answer: {
          $arrayElemAt: [
            {
              $filter: {
                input: '$answers',
                as: 'm',
                cond: {
                  $and: [
                    { $eq: ['$$m.user', '$_id.user'] },
                    { $eq: ['$$m.tenantId', '$_id.tenant'] },
                    { $eq: ['$$m.conversationId', '$_id.conversation'] },
                    { $eq: ['$$m.model', '$_id.agent'] },
                    { $ne: ['$$m.isCreatedByUser', true] },
                    { $ne: ['$$m.isTemporary', true] },
                    { $gte: ['$$m.createdAt', previousFrom] },
                    { $lte: ['$$m.createdAt', to] },
                  ],
                },
              },
            },
            0,
          ],
        },
      },
    },
    { $unwind: { path: '$charges', includeArrayIndex: 'index' } },
    {
      $group: {
        // Collapse date pairs before collecting buckets. The number of entries
        // per model depends on the window, never on the number of responses.
        _id: {
          model: '$charges._id.model',
          current: '$charges._id.current',
          date: '$charges._id.date',
          answer: {
            $cond: [
              { $and: [{ $eq: ['$index', 0] }, { $gt: ['$answer.tokenCount', 0] }] },
              {
                current: { $gte: ['$answer.createdAt', from] },
                date: bucketExpression(bucket, timeZone, '$answer.createdAt'),
              },
              null,
            ],
          },
        },
        promptTokens: { $sum: '$charges.promptTokens' },
        completionTokens: { $sum: '$charges.completionTokens' },
        cost: { $sum: '$charges.cost' },
        calls: { $sum: '$charges.calls' },
        tokens: { $sum: '$charges.delegated' },
        overlap: { $sum: { $min: ['$delegated', { $ifNull: ['$answer.tokenCount', 0] }] } },
      },
    },
    {
      $group: {
        _id: { model: '$_id.model', current: '$_id.current' },
        promptTokens: { $sum: '$promptTokens' },
        completionTokens: { $sum: '$completionTokens' },
        cost: { $sum: '$cost' },
        calls: { $sum: '$calls' },
        buckets: {
          $push: {
            date: '$_id.date',
            tokens: '$tokens',
            answer: '$_id.answer',
            overlap: '$overlap',
          },
        },
      },
    },
  ];
}

const tokenCount = { $ifNull: ['$tokenCount', 0] };
/** A saved message joins its conversation's `messages` ids, so a conversation without any is
 *  usually one nobody wrote in (a placeholder or a fixture) and is left out of every count. */
const withMessages = { 'messages.0': { $exists: true } };
const sumWhen = (condition: unknown) => ({ $sum: { $cond: [condition, 1, 0] } });

function bucketExpression(bucket: 'hour' | 'day', timeZone: string, date = '$createdAt') {
  return {
    $dateToString: {
      format: bucket === 'hour' ? '%Y-%m-%dT%H' : '%Y-%m-%d',
      date,
      timezone: timeZone,
    },
  };
}

function hourKey(date: Date, timeZone: string) {
  const parts = new Map(
    new Intl.DateTimeFormat('en', {
      day: '2-digit',
      hour: '2-digit',
      hourCycle: 'h23',
      month: '2-digit',
      timeZone,
      year: 'numeric',
    })
      .formatToParts(date)
      .map((part) => [part.type, part.value]),
  );
  return `${parts.get('year')}-${parts.get('month')}-${parts.get('day')}T${parts.get('hour')}`;
}

function emptyTimeline(from: Date, to: Date, bucket: 'hour' | 'day', timeZone: string) {
  const points = new Map<string, TInsightsPoint>();
  const add = (date: string) => {
    if (!points.has(date)) {
      points.set(date, { date, conversations: 0, users: 0, messages: 0, totalTokens: 0 });
    }
  };
  if (bucket === 'hour') {
    /** Quarter-hour steps meet every local hour the window touches, in zones offset by 30 or
     *  45 minutes as well as whole hours; the end's own hour closes the line. */
    for (let instant = from.getTime(); instant < to.getTime(); instant += hourMs / 4) {
      add(hourKey(new Date(instant), timeZone));
    }
    add(hourKey(to, timeZone));
    return points;
  }
  const lastDay = dateKey(to, timeZone);
  for (let key = dateKey(from, timeZone); key <= lastDay; key = addCalendarDaysToKey(key, 1)) {
    add(key);
  }
  return points;
}

const userName = (user?: UserSummary) => user?.name || user?.username || '';

async function findUsers(
  User: Model<IUser>,
  tenant: Record<string, unknown>,
  ids: Iterable<string>,
): Promise<Map<string, UserSummary>> {
  const userIds = [...new Set(ids)].filter(isNonEmptyString);
  if (userIds.length === 0) {
    return new Map();
  }
  const rows = await User.find({ ...tenant, _id: { $in: userIds } })
    .select('_id name username email')
    .lean<UserSummary[]>();
  return new Map(rows.map((user) => [user._id.toString(), user]));
}

/** A conversation as its owner sees it: ids are unique per owner, not per tenant. */
type OwnedConversation = { _id: { conversationId: string; user: string } };

function resolveScope(options: Scoped & { scope?: InsightsScope; agentIds?: string[] }) {
  const scope: InsightsScope = options.scope === 'all' ? 'all' : 'agents';
  const agentIds = [...new Set(options.agentIds ?? [])].sort((a, b) => a.localeCompare(b));
  return { scope, agentIds };
}

export function createInsightsMethods(mongoose: typeof import('mongoose')): InsightsMethods {
  const models = () => ({
    Conversation: mongoose.models.Conversation as Model<IConversation>,
    Message: mongoose.models.Message as Model<IMessage>,
    Transaction: mongoose.models.Transaction as Model<ITransaction>,
    User: mongoose.models.User as Model<IUser>,
  });

  /**
   * Narrows `match` to conversations someone wrote in. Most carry their message ids; imports,
   * forks and duplicates save their messages without them, so the conversations with no ids are
   * checked against the messages themselves, and only the real placeholders drop out.
   *
   * A conversation id is unique per owner, not per tenant, so conversations are read as pairs.
   * Only the ones this request could count are read (its window, tenant and agents), streamed in
   * batches so no query or result grows with the number of imports, and each batch is checked
   * with one message query that returns every owner of its ids. The match then names the
   * recovered ids with a single `$in`, and only the rare placeholder that shares a recovered id
   * under another owner as a pair.
   */
  async function written(
    match: Record<string, unknown>,
    scope: InsightsScope,
    agentIds: string[],
    tenantId?: string,
  ) {
    const { Conversation, Message } = models();
    const byPair = { $group: { _id: { conversationId: '$conversationId', user: '$user' } } };
    const key = ({ conversationId, user }: OwnedConversation['_id']) =>
      `${conversationId}\n${user}`;
    const recovered = new Set<string>();
    const collisions: OwnedConversation['_id'][] = [];
    const check = async (batch: OwnedConversation['_id'][]) => {
      const pairs: OwnedConversation[] = await Message.aggregate([
        {
          $match: {
            ...tenantMatch(tenantId),
            conversationId: { $in: [...new Set(batch.map((pair) => pair.conversationId))] },
          },
        },
        byPair,
      ]);
      const owners = new Set(pairs.map(({ _id }) => key(_id)));
      const answered = new Set(pairs.map(({ _id }) => _id.conversationId));
      for (const pair of batch) {
        if (owners.has(key(pair))) {
          recovered.add(pair.conversationId);
        } else if (answered.has(pair.conversationId)) {
          collisions.push(pair);
        }
      }
    };
    const bare = Conversation.aggregate<OwnedConversation>([
      ...scopedConversations({ ...match, 'messages.0': { $exists: false } }, scope, agentIds),
      byPair,
    ]).cursor({ batchSize: recoveryBatch });
    let batch: OwnedConversation['_id'][] = [];
    for await (const { _id } of bare) {
      batch.push(_id);
      if (batch.length === recoveryBatch) {
        await check(batch);
        batch = [];
      }
    }
    if (batch.length > 0) {
      await check(batch);
    }
    if (recovered.size === 0) {
      return { ...match, ...withMessages };
    }
    const recoveredMatch = {
      conversationId: { $in: [...recovered] },
      ...(collisions.length > 0 ? { $nor: collisions } : {}),
    };
    /* In `$and`, since the agents scope adds an `$or` of its own to the same match. */
    return { ...match, $and: [{ $or: [withMessages, recoveredMatch] }] };
  }

  async function getInsights(options: InsightsOptions = {}): Promise<TInsightsResponse> {
    const { Conversation, Message, Transaction, User } = models();
    const { scope, agentIds } = resolveScope(options);
    const { from, to } = resolveRange(options);
    const timeZone = validTimeZone(options.timeZone);
    const limit = Math.min(maxLimit, Math.max(1, Math.floor(options.limit ?? defaultLimit)));
    const bucket = options.range === '24h' ? 'hour' : 'day';
    /** The comparison window is the same length, ending where this one starts. */
    const previousFrom = new Date(from.getTime() - (to.getTime() - from.getTime()));
    const tenant = tenantMatch(options.tenantId);
    const both = { $gte: previousFrom, $lte: to };
    const current = { $gte: from, $lte: to };
    const isCurrent = { $gte: ['$createdAt', from] };
    const bucketKey = bucketExpression(bucket, timeZone);
    const churnedCutoff = new Date(to.getTime() - churnedUserWindowDays * dayMs);
    const churnedActivityFrom = new Date(from.getTime() - churnedUserWindowDays * dayMs);

    // A selected worker typically owns few chats. Bound the candidate list and use the
    // existing date scan for large catalogs. The join still validates every owner and root.
    const [conversationMatch, roots] = await Promise.all([
      written(
        {
          ...tenant,
          isTemporary: { $ne: true },
          subagentThread: { $exists: false },
          user: { $nin: [null, ''] },
          createdAt: both,
        },
        scope,
        agentIds,
        options.tenantId,
      ),
      scope === 'agents' && agentIds.length === 1
        ? Conversation.aggregate<{ conversationId: string }>([
            ...conversationScope({ ...tenant, isTemporary: { $ne: true } }, agentIds),
            { $limit: recoveryBatch + 1 },
            { $project: { _id: 0, conversationId: 1 } },
          ])
        : null,
    ]);
    const candidates =
      roots && roots.length <= recoveryBatch
        ? {
            $or: [
              { agentId: agentIds[0] },
              { conversationId: { $in: roots.map((row) => row.conversationId) } },
            ],
          }
        : {};
    /** The agents scope drops subagent threads through its conversation join; the whole
     *  deployment reads messages directly, so it tells threads apart by their reserved ids.
     *  Their spend still counts: that work was paid for. */
    const messageMatch = {
      ...tenant,
      user: { $nin: [null, ''] },
      isTemporary: { $ne: true },
      ...(scope === 'all' ? { conversationId: { $not: SUBAGENT_THREAD_ID_PATTERN } } : {}),
    };
    const conversations = (createdAt: Record<string, Date>) =>
      scopedConversations({ ...conversationMatch, createdAt }, scope, agentIds);
    const messages = (match: Record<string, unknown>) =>
      scopedMessages({ ...messageMatch, ...match }, scope, agentIds, options.tenantId);

    /** Each question is its own pipeline rather than one `$facet`, which DocumentDB lacks;
     *  they run together, so the wait is the slowest of them. */
    const [
      conversationBuckets,
      endpointRows,
      agentRows,
      messageBuckets,
      heatmapCells,
      responseModels,
      people,
      spendRows,
      newUsers,
      churnedRows,
    ] = await Promise.all([
      Conversation.aggregate<ConversationBucket>([
        ...conversations(both),
        {
          $group: { _id: { date: bucketKey, current: isCurrent }, conversations: { $sum: 1 } },
        },
      ]),
      scope === 'all'
        ? Conversation.aggregate<EndpointCount>([
            ...conversations(current),
            { $group: { _id: '$endpoint', conversations: { $sum: 1 } } },
            { $sort: { conversations: -1, _id: 1 } },
          ])
        : Promise.resolve([] as EndpointCount[]),
      Conversation.aggregate<AgentCount>([
        ...conversations(current),
        { $match: { insightsAgentId: { $nin: [null, ''] } } },
        {
          $group: {
            _id: '$insightsAgentId',
            conversations: { $sum: 1 },
            users: { $addToSet: '$user' },
          },
        },
        { $project: { conversations: 1, users: { $size: '$users' } } },
        { $sort: { conversations: -1, _id: 1 } },
        { $limit: limit },
      ]),
      Message.aggregate<MessageBucket>([
        ...messages({ createdAt: both }),
        {
          $group: {
            _id: { date: bucketKey, current: isCurrent, user: '$user' },
            messages: { $sum: 1 },
            totalTokens: { $sum: tokenCount },
          },
        },
        {
          $group: {
            _id: { date: '$_id.date', current: '$_id.current' },
            users: { $sum: 1 },
            messages: { $sum: '$messages' },
            totalTokens: { $sum: '$totalTokens' },
          },
        },
      ]),
      Message.aggregate<HeatmapCell>([
        ...messages({ createdAt: current, isCreatedByUser: true }),
        {
          $group: {
            _id: { $dateToString: { format: '%w-%H', date: '$createdAt', timezone: timeZone } },
            messages: { $sum: 1 },
          },
        },
      ]),
      Message.aggregate<ResponseModel>([
        ...messages({ createdAt: current, isCreatedByUser: { $ne: true } }),
        {
          $group: {
            _id: '$model',
            messages: { $sum: 1 },
            totalTokens: { $sum: tokenCount },
            errors: sumWhen({ $eq: ['$error', true] }),
            positive: sumWhen({ $eq: ['$feedback.rating', 'thumbsUp'] }),
            negative: sumWhen({ $eq: ['$feedback.rating', 'thumbsDown'] }),
          },
        },
        { $sort: { messages: -1, _id: 1 } },
      ]),
      /** One pass over people answers both who was active in each window and who led. */
      Message.aggregate<PersonRow>([
        ...messages({ createdAt: both }),
        {
          $group: {
            _id: '$user',
            current: { $max: { $cond: [isCurrent, 1, 0] } },
            previous: { $max: { $cond: [isCurrent, 0, 1] } },
            messages: { $sum: { $cond: [isCurrent, 1, 0] } },
            conversations: { $addToSet: { $cond: [isCurrent, '$conversationId', null] } },
          },
        },
      ]),
      Transaction.aggregate<SpendRow>(
        [
          ...scopedTransactions(
            {
              ...tenant,
              ...candidates,
              tokenType: { $in: ['prompt', 'completion'] },
              createdAt: both,
            },
            scope,
            agentIds,
            options.tenantId,
          ),
          ...spendStages(scope, agentIds, from, to, previousFrom, bucket, timeZone),
        ],
        { allowDiskUse: true },
      ),
      scope === 'all'
        ? Promise.all([
            User.countDocuments({ ...tenant, createdAt: current }),
            User.countDocuments({ ...tenant, createdAt: { $gte: previousFrom, $lt: from } }),
          ])
        : Promise.resolve(null),
      Message.aggregate<ChurnedUserActivity>([
        ...messages({ isCreatedByUser: true, createdAt: { $gte: churnedActivityFrom, $lte: to } }),
        { $group: { _id: '$user', lastSeen: { $max: '$createdAt' } } },
        { $match: { lastSeen: { $gte: churnedActivityFrom, $lte: churnedCutoff } } },
        { $sort: { lastSeen: -1, _id: 1 } },
        { $limit: limit },
      ]),
    ]);

    const userRows: UserActivity[] = people
      .filter((row) => row.current === 1)
      .map((row) => ({
        _id: row._id,
        messages: row.messages,
        conversations: row.conversations.filter((id) => id != null).length,
      }))
      .sort((a, b) => b.messages - a.messages || a._id.localeCompare(b._id))
      .slice(0, limit);
    const churnedIds = churnedRows.map(({ _id }) => _id);
    const [churnedSummaries, users] = await Promise.all([
      churnedIds.length === 0
        ? Promise.resolve([] as ChurnedUserSummary[])
        : Message.aggregate<ChurnedUserSummary>([
            ...messages({
              isCreatedByUser: true,
              user: { $in: churnedIds },
              createdAt: { $lte: to },
            }),
            {
              $group: {
                _id: { user: '$user', conversationId: '$conversationId' },
                messages: { $sum: 1 },
                firstSeen: { $min: '$createdAt' },
              },
            },
            {
              $group: {
                _id: '$_id.user',
                conversations: { $sum: 1 },
                messages: { $sum: '$messages' },
                firstSeen: { $min: '$firstSeen' },
              },
            },
          ]),
      findUsers(User, tenant, [...userRows.map(({ _id }) => _id), ...churnedIds]),
    ]);

    const timeline = emptyTimeline(from, to, bucket, timeZone);
    const previousLine = emptyTimeline(
      previousFrom,
      new Date(from.getTime() - 1),
      bucket,
      timeZone,
    );
    /** A key the empty line lacks (a DST hour) is still counted in its window's totals. */
    const into = ({ date: key, current: inCurrent }: BucketRow['_id']) => {
      const line = inCurrent ? timeline : previousLine;
      const existing = line.get(key);
      if (existing) {
        return existing;
      }
      const created = { date: key, conversations: 0, users: 0, messages: 0, totalTokens: 0 };
      line.set(key, created);
      return created;
    };
    for (const row of conversationBuckets) {
      into(row._id).conversations = row.conversations;
    }
    for (const row of messageBuckets) {
      Object.assign(into(row._id), {
        users: row.users,
        messages: row.messages,
        totalTokens: row.totalTokens,
      });
    }
    // Charges belong to their billing dates. Remove the visible answer once
    // from its save date, even across a window boundary.
    for (const { _id, buckets } of spendRows) {
      for (const { date, tokens, answer, overlap } of buckets ?? []) {
        if (date) into({ date, current: _id.current }).totalTokens += tokens;
        if (answer) into(answer).totalTokens -= overlap;
      }
    }
    const ordered = (line: Map<string, TInsightsPoint>) =>
      [...line.values()].sort((a, b) => a.date.localeCompare(b.date));
    const points = ordered(timeline);
    const previousPoints = ordered(previousLine);
    const total = (line: TInsightsPoint[], key: 'conversations' | 'messages' | 'totalTokens') =>
      line.reduce((sum, row) => sum + row[key], 0);
    const sum = (key: 'conversations' | 'messages' | 'totalTokens') => total(points, key);

    const spend = (wanted: boolean) => {
      const rows = spendRows.filter(({ _id }) => _id.current === wanted);
      return rows.length > 0
        ? rows.reduce((total, row) => total + row.cost, 0) / creditsPerDollar
        : null;
    };
    const summary: TInsightsSummary = {
      totalUsers: people.reduce((total, row) => total + row.current, 0),
      totalConversations: sum('conversations'),
      totalMessages: sum('messages'),
      totalTokens: sum('totalTokens'),
      totalCost: spend(true),
      newUsers: newUsers?.[0] ?? null,
    };
    const previous: TInsightsSummary = {
      totalUsers: people.reduce((total, row) => total + row.previous, 0),
      totalConversations: total(previousPoints, 'conversations'),
      totalMessages: total(previousPoints, 'messages'),
      totalTokens: total(previousPoints, 'totalTokens'),
      totalCost: spend(false),
      newUsers: newUsers?.[1] ?? null,
    };

    const agentNames = new Map((options.agents ?? []).map((agent) => [agent.id, agent.name]));
    const spent = spendRows
      .filter(({ _id }) => _id.current)
      .sort((a, b) => b.cost - a.cost || b.promptTokens - a.promptTokens)
      .slice(0, limit);
    /** Recorded spend names the model that ran; without transactions, fall back to the
     *  responses, whose model is the agent id for agent conversations. */
    const modelRows: TInsightsModel[] =
      spent.length > 0
        ? spent.map((row) => ({
            model: row._id.model ?? '',
            messages: row.calls,
            promptTokens: row.promptTokens,
            completionTokens: row.completionTokens,
            totalTokens: row.promptTokens + row.completionTokens,
            cost: row.cost / creditsPerDollar,
          }))
        : responseModels.slice(0, limit).map((row) => ({
            model: agentNames.get(row._id ?? '') ?? row._id ?? '',
            messages: row.messages,
            promptTokens: 0,
            completionTokens: row.totalTokens,
            totalTokens: row.totalTokens,
            cost: null,
          }));

    const heatmap = Array.from({ length: 7 }, () => Array<number>(24).fill(0));
    for (const cell of heatmapCells) {
      const [day, hour] = cell._id.split('-').map(Number);
      if (day >= 1 && day <= 7 && hour >= 0 && hour < 24) {
        heatmap[day - 1][hour] = cell.messages;
      }
    }

    const quality = responseModels.reduce(
      (totals, row) => ({
        responses: totals.responses + row.messages,
        errors: totals.errors + row.errors,
        positive: totals.positive + row.positive,
        negative: totals.negative + row.negative,
      }),
      { responses: 0, errors: 0, positive: 0, negative: 0 },
    );

    const toUser = (row: UserActivity) => ({
      userId: row._id,
      name: userName(users.get(row._id)),
      email: users.get(row._id)?.email ?? '',
      conversations: row.conversations,
      messages: row.messages,
    });
    const churnedById = new Map(churnedSummaries.map((row) => [row._id, row]));

    return {
      scope,
      agents: options.agents ?? [],
      range: { from: from.toISOString(), to: to.toISOString(), bucket },
      summary,
      previous,
      timeline: points,
      previousTimeline: previousPoints,
      models: modelRows,
      endpoints: endpointRows.map((row) => ({
        endpoint: row._id ?? '',
        conversations: row.conversations,
      })),
      topAgents: agentRows.map((row) => ({
        id: row._id,
        name: agentNames.get(row._id) ?? row._id,
        conversations: row.conversations,
        users: row.users,
      })),
      heatmap,
      quality,
      topUsers: userRows.map(toUser),
      churnedUsers: churnedRows.map((row): TInsightsChurnedUser => {
        const summaryRow = churnedById.get(row._id);
        return {
          ...toUser({
            _id: row._id,
            messages: summaryRow?.messages ?? 0,
            conversations: summaryRow?.conversations ?? 0,
          }),
          firstSeen: summaryRow?.firstSeen.toISOString() ?? row.lastSeen.toISOString(),
          lastSeen: row.lastSeen.toISOString(),
        };
      }),
    };
  }

  async function getInsightsConversations(
    options: InsightsConversationsOptions = {},
  ): Promise<TInsightsConversationsResponse> {
    const { Conversation, Message, User } = models();
    const { scope, agentIds } = resolveScope(options);
    const page = Math.max(1, Math.floor(options.page ?? 1));
    const pageSize = Math.min(50, Math.max(5, Math.floor(options.pageSize ?? 10)));
    const { from, to } = resolveRange(options);
    const tenant = tenantMatch(options.tenantId);
    const conversationPipeline = scopedConversations(
      await written(
        {
          ...tenant,
          isTemporary: { $ne: true },
          subagentThread: { $exists: false },
          user: { $nin: [null, ''] },
          createdAt: { $gte: from, $lte: to },
        },
        scope,
        agentIds,
        options.tenantId,
      ),
      scope,
      agentIds,
    );
    const requestedSearch = options.search?.trim().slice(0, INSIGHTS_SEARCH_MAX_LENGTH) ?? '';
    const search = requestedSearch.length >= INSIGHTS_SEARCH_MIN_LENGTH ? requestedSearch : '';
    const searchRegex = search ? new RegExp(escapeRegex(search), 'i') : undefined;
    const pipeline: PipelineStage[] = searchRegex
      ? [
          ...conversationPipeline,
          {
            $addFields: {
              insightsUserId: {
                $convert: { input: '$user', to: 'objectId', onError: null, onNull: null },
              },
            },
          },
          {
            $lookup: {
              from: 'users',
              localField: 'insightsUserId',
              foreignField: '_id',
              as: 'matchedIdentity',
            },
          },
          {
            $match: {
              $or: [
                { conversationId: searchRegex },
                { user: searchRegex },
                {
                  matchedIdentity: {
                    $elemMatch: {
                      ...tenant,
                      $or: [
                        { name: searchRegex },
                        { username: searchRegex },
                        { email: searchRegex },
                      ],
                    },
                  },
                },
              ],
            },
          },
        ]
      : conversationPipeline;

    /** The page and its count are separate pipelines rather than one `$facet`, which
     *  DocumentDB lacks. */
    const [rows, counted] = await Promise.all([
      Conversation.aggregate<RecentConversation>([
        ...pipeline,
        { $sort: { createdAt: -1, _id: -1 } },
        { $skip: (page - 1) * pageSize },
        { $limit: pageSize },
        {
          $project: {
            _id: 0,
            conversationId: 1,
            title: 1,
            agentId: '$insightsAgentId',
            endpoint: 1,
            model: 1,
            date: '$createdAt',
            userId: '$user',
          },
        },
      ]),
      Conversation.aggregate<CountResult>([...pipeline, { $count: 'total' }]),
    ]);
    const total = counted[0]?.total ?? 0;
    const owners = rows
      .filter(
        (row): row is RecentConversation & { userId: string } =>
          isNonEmptyString(row.conversationId) && isNonEmptyString(row.userId),
      )
      .map(({ conversationId, userId }) => ({ conversationId, userId }));
    const conversationIds = [...new Set(owners.map(({ conversationId }) => conversationId))];
    const ownerMatches = owners.map(conversationOwnerMatch);
    const messageMatch = {
      ...tenant,
      isTemporary: { $ne: true },
      user: { $nin: [null, ''] },
      conversationId: { $in: conversationIds },
      $or: ownerMatches,
    };

    const [summaries, firstMessages, users] = await Promise.all([
      owners.length === 0
        ? Promise.resolve([] as ConversationMessageSummary[])
        : Message.aggregate<ConversationMessageSummary>([
            /** The counts cover the window; the first prompt below may predate it, as in an
             *  imported conversation. */
            ...scopedMessages(
              { ...messageMatch, createdAt: { $gte: from, $lte: to } },
              scope,
              agentIds,
              options.tenantId,
            ),
            {
              $group: {
                _id: { conversationId: '$conversationId', userId: '$user' },
                messages: { $sum: 1 },
                totalTokens: { $sum: tokenCount },
              },
            },
          ]),
      owners.length === 0
        ? Promise.resolve([] as FirstMessage[])
        : Message.aggregate<FirstMessage>([
            ...scopedMessages(
              { ...messageMatch, isCreatedByUser: true },
              scope,
              agentIds,
              options.tenantId,
            ),
            { $sort: { createdAt: 1, _id: 1 } },
            {
              $group: {
                _id: { conversationId: '$conversationId', userId: '$user' },
                text: { $first: { $ifNull: ['$text', ''] } },
              },
            },
          ]),
      findUsers(
        User,
        tenant,
        rows.map(({ userId }) => userId),
      ),
    ]);

    const agentNames = new Map((options.agents ?? []).map((agent) => [agent.id, agent.name]));
    const summaryByOwner = new Map(
      summaries.map((summary) => [conversationOwnerKey(summary._id), summary]),
    );
    const firstByOwner = new Map(
      firstMessages.map((message) => [conversationOwnerKey(message._id), message.text]),
    );

    return {
      conversations: rows.map((row): TInsightsConversation => {
        const userId = isNonEmptyString(row.userId) ? row.userId : '';
        const user = userId ? users.get(userId) : undefined;
        const ownerKey = conversationOwnerKey({ conversationId: row.conversationId, userId });
        const summary = summaryByOwner.get(ownerKey);
        const agentId = row.agentId ?? '';
        return {
          conversationId: row.conversationId,
          title: row.title ?? '',
          agentId,
          agentName: agentId ? (agentNames.get(agentId) ?? agentId) : '',
          endpoint: row.endpoint ?? '',
          model: row.model ?? '',
          userId,
          date: row.date.toISOString(),
          name: userName(user),
          email: user?.email ?? '',
          firstMessage: firstByOwner.get(ownerKey) ?? '',
          messages: summary?.messages ?? 0,
          totalTokens: summary?.totalTokens ?? 0,
        };
      }),
      page,
      pageSize,
      pages: Math.max(1, Math.ceil(total / pageSize)),
      total,
    };
  }

  return { getInsights, getInsightsConversations };
}

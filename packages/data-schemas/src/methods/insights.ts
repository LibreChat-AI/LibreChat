import _ from 'lodash';
import {
  Constants,
  FEEDBACK_TAGS,
  INSIGHTS_COMMENT_LIMIT,
  INSIGHTS_MAX_RANGE_DAYS,
  INSIGHTS_SEARCH_MAX_LENGTH,
  INSIGHTS_SEARCH_MIN_LENGTH,
  pruneSubagentReferences,
} from 'librechat-data-provider';
import type {
  InsightsScope,
  TFeedbackTagKey,
  TFeedbackRating,
  TInsightsAgent,
  TInsightsPoint,
  TInsightsModel,
  TInsightsParams,
  TInsightsReplies,
  TInsightsSummary,
  TInsightsResponse,
  TInsightsChurnedUser,
  TInsightsAgentVersion,
  TInsightsConversation,
  TInsightsConversationsParams,
  TInsightsConversationsResponse,
} from 'librechat-data-provider';
import type { Model, PipelineStage } from 'mongoose';
import type { IAgent, IConversation, IMessage, IMongoFile, IUser } from '~/types';
import type { ExcludedPair } from './insightsAttribution';
import type { ITransaction } from '~/schema/transaction';
import type { AgentDeps } from './agent';
import { SUBAGENT_THREAD_ID_PATTERN } from '~/utils/subagentThreadId';
import { SERVER_AUTHORED_MESSAGE_FILTER } from '~/utils/authored';
import { clearExcludedRecords } from './insightsAttribution';
import { pruneEdges, requiresSkillsDisable } from './agent';
import { filterExistingSkillIds } from './skill';

type Scoped = {
  tenantId?: string;
  agents?: TInsightsAgent[];
  /** Rows in each ranking, from `interface.insights.limit`. */
  limit?: number;
  details?: boolean;
  commentLimit?: number;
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
type ReplyCounts = TInsightsReplies & Partial<Record<`feedback_${string}`, number>>;
type MessageBucket = BucketRow &
  ReplyCounts & { users: number; messages: number; totalTokens: number; lastUsed: Date };
type PersonRow = {
  _id: string;
  current: number;
  previous: number;
  messages: number;
  conversations: Array<string | null>;
};
/** Weekday (1 is Sunday) and hour, as `$dateToString` writes `%w-%H`. */
type HeatmapCell = { _id: string; messages: number };
type ResponseModel = TInsightsReplies & {
  _id: string | null;
  messages: number;
  totalTokens: number;
};
type UserActivity = { _id: string; messages: number; conversations: number };
type EndpointCount = { _id: string | null; conversations: number };
type AgentCount = { _id: string; conversations: number; users: number };
type SpendRow = {
  _id: BucketRow['_id'] & { model: string | null };
  promptTokens: number;
  completionTokens: number;
  cost: number;
  calls: number;
};
type ReplyIdentity = { conversationId: string; user: string; messageId: string };
type ReplyModel = { _id: ReplyIdentity; model: unknown };
type Reply = ReplyIdentity & {
  outcome: 'completed' | 'failed' | 'interrupted';
  rating?: unknown;
};
type CommentRow = {
  agentId: string;
  date: Date;
  rating: TFeedbackRating;
  tag?: unknown;
  text: string;
};
type VersionSettings = {
  [setting: string]: unknown;
  tools?: unknown[];
  skills?: string[];
  tool_resources?: Record<string, { file_ids?: string[] } | null>;
  capabilities?: unknown[];
  edges?: IAgent['edges'];
  agent_ids?: string[];
  subagents?: IAgent['subagents'];
  updatedAt?: Date | string | null;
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
const replyBatch = 1000;
const replyLookups = 4;
const replyUsageWindowMs = dayMs;
const maxRebuilds = 3;
const replyUsageContexts = ['message', 'abort', 'incomplete', 'reasoning', null];

const isReply = {
  $and: [
    { $eq: ['$isCreatedByUser', false] },
    { $ne: ['$isUserSubmitted', true] },
    { $eq: [{ $ifNull: ['$metadata.responseInputRole', null] }, null] },
    { $ne: ['$playgroundOrigin', true] },
  ],
};
const tagKeys = new Set<unknown>(FEEDBACK_TAGS.map(({ key }) => key));
const feedbackTag = (tag: unknown) => (tagKeys.has(tag) ? (tag as TFeedbackTagKey) : null);

const replyMatch = {
  ...SERVER_AUTHORED_MESSAGE_FILTER,
  'metadata.responseInputRole': null,
  playgroundOrigin: { $ne: true },
};
const finishReason = { $ifNull: ['$finish_reason', null] };
const failedReasons = [
  'failed',
  Constants.ASSISTANT_OUTPUT_BLOCKED_FINISH_REASON,
  Constants.ASSISTANT_OUTPUT_FAILED_FINISH_REASON,
];
const interruptedReasons = [
  'cancelled',
  'incomplete',
  'length',
  Constants.TOOL_CALL_LIMIT_FINISH_REASON,
];
const responseRating = { $cond: [isReply, '$feedback.rating', null] };
const responseOutcome = {
  $cond: [
    isReply,
    {
      $cond: [
        {
          $or: [
            { $eq: ['$error', true] },
            { $in: ['error', { $ifNull: ['$content.type', []] }] },
            { $in: [finishReason, failedReasons] },
          ],
        },
        'failed',
        {
          $cond: [
            {
              $or: [{ $eq: ['$unfinished', true] }, { $in: [finishReason, interruptedReasons] }],
            },
            'interrupted',
            'completed',
          ],
        },
      ],
    },
    null,
  ],
};

function tenantMatch(tenantId?: string) {
  return tenantId ? { tenantId } : { tenantId: { $exists: false } };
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

function scopedRecords(
  match: Record<string, unknown>,
  scope: InsightsScope,
  agentIds: string[],
): PipelineStage[] {
  return [
    { $match: scope === 'agents' ? { ...match, insightsAgentId: { $in: agentIds } } : match },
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

const tokenCount = { $ifNull: ['$tokenCount', 0] };
/** A saved message joins its conversation's `messages` ids, so a conversation without any is
 *  usually one nobody wrote in (a placeholder or a fixture) and is left out of every count. */
const withMessages = { 'messages.0': { $exists: true } };
const sumWhen = (condition: unknown) => ({ $sum: { $cond: [condition, 1, 0] } });
const outcomeCounts = {
  responses: sumWhen({ $ne: ['$insightsOutcome', null] }),
  completedResponses: sumWhen({ $eq: ['$insightsOutcome', 'completed'] }),
  failedResponses: sumWhen({ $eq: ['$insightsOutcome', 'failed'] }),
  interruptedResponses: sumWhen({ $eq: ['$insightsOutcome', 'interrupted'] }),
  thumbsUp: sumWhen({ $eq: ['$insightsRating', 'thumbsUp'] }),
  thumbsDown: sumWhen({ $eq: ['$insightsRating', 'thumbsDown'] }),
};
const replyCounts = {
  ...outcomeCounts,
  ...Object.fromEntries(
    FEEDBACK_TAGS.map(({ key, direction }) => [
      `feedback_${key}`,
      sumWhen({
        $and: [{ $eq: ['$insightsRating', direction] }, { $eq: ['$insightsTag', key] }],
      }),
    ]),
  ),
};
const pointCounts = [
  'users',
  'messages',
  'totalTokens',
  'responses',
  'completedResponses',
  'failedResponses',
  'interruptedResponses',
  'thumbsUp',
  'thumbsDown',
] as const;
type PointCount = (typeof pointCounts)[number] | 'conversations';

const emptyPoint = (date: string): TInsightsPoint => ({
  date,
  conversations: 0,
  users: 0,
  messages: 0,
  totalTokens: 0,
  responses: 0,
  completedResponses: 0,
  failedResponses: 0,
  interruptedResponses: 0,
  thumbsUp: 0,
  thumbsDown: 0,
  cost: null,
});

const emptyReplies = (): TInsightsReplies => ({
  responses: 0,
  completedResponses: 0,
  failedResponses: 0,
  interruptedResponses: 0,
  thumbsUp: 0,
  thumbsDown: 0,
});

const modelName = (model: unknown): string => (typeof model === 'string' ? model : '');
const replyKey = ({ conversationId, user, messageId }: ReplyIdentity): string =>
  JSON.stringify([conversationId, user, messageId]);

const presentationSettings = ['avatar', 'category', 'support_contact'];

const comparable = (value: unknown) => {
  const empty = (Array.isArray(value) || _.isPlainObject(value)) && _.isEmpty(value);
  if (!value || empty) return null;
  return Array.isArray(value) ? _.sortBy(value, (item) => JSON.stringify(item)) : value;
};

const matchesCurrentSettings = (
  settings: string[],
  version: VersionSettings,
  current: VersionSettings,
) =>
  _.difference(settings, presentationSettings).every((field) =>
    _.isEqual(comparable(version[field]), comparable(current[field])),
  );

const unversioned = [
  'id',
  'author',
  'authorName',
  'favoriteCount',
  'favoriteRaisedAt',
  'is_promoted',
  'mcpServerGrants',
  'mcpServerNames',
  'tenantId',
  'versions',
];

const restoredDifferences = (
  settings: string[],
  version: VersionSettings,
  current: VersionSettings,
) =>
  settings.filter((field) => !_.isEqual(comparable(version[field]), comparable(current[field])))
    .length;

const linkedSkills = ({ skills }: VersionSettings): string[] => skills ?? [];

const linkedFiles = ({ tool_resources }: VersionSettings): string[] =>
  _.compact(_.flatMap(_.values(tool_resources), 'file_ids'));

const edgeEnds = (edges?: IAgent['edges']): unknown[] =>
  (edges ?? []).flatMap(({ from, to }) => [from, to].flat());

const linkedAgents = ({ edges, agent_ids, subagents }: VersionSettings): string[] =>
  _.uniq(
    [
      ...edgeEnds(edges),
      ...(agent_ids ?? []),
      ...(subagents?.agent_ids ?? []),
      ...(subagents?.graphs ?? []).flatMap((graph) => [
        ...(graph.agent_ids ?? []),
        graph.entry_agent_id,
        graph.result_agent_id,
        ...edgeEnds(graph.edges),
      ]),
    ].filter((id): id is string => typeof id === 'string' && id !== ''),
  );

function withoutDeleted(
  version: VersionSettings,
  skillIds: string[],
  fileIds: string[],
  agentIds: string[],
): VersionSettings {
  const linked = linkedSkills(version);
  const skills = _.difference(linked, skillIds);
  const emptied = linked.length > 0 && skills.length === 0;
  const removed = new Set(agentIds);
  const { agent_ids, subagents } = version;
  return {
    ...version,
    ...(linkedAgents(version).some((id) => removed.has(id)) && {
      edges: pruneEdges(version.edges, removed),
      ...(agent_ids != null && { agent_ids: agent_ids.filter((id) => !removed.has(id)) }),
      ...(subagents != null && { subagents: pruneSubagentReferences(subagents, removed) }),
    }),
    ...(linked.length > 0 && { skills }),
    ...(emptied && requiresSkillsDisable(version.skills_scope) && { skills_enabled: false }),
    ...(linkedFiles(version).length > 0 && {
      tool_resources: _.mapValues(version.tool_resources, (resource) =>
        resource?.file_ids
          ? { ...resource, file_ids: _.difference(resource.file_ids, fileIds) }
          : resource,
      ),
    }),
  };
}

async function withoutDeletedLinks(
  mongoose: typeof import('mongoose'),
  versions: VersionSettings[],
  current: VersionSettings,
  isExternalSkillId: AgentDeps['isExternalSkillId'],
  tenantId?: string,
): Promise<VersionSettings[]> {
  const unlinked = (linked: (settings: VersionSettings) => string[]) =>
    _.difference(_.uniq(versions.flatMap(linked)), linked(current));
  const skillIds = unlinked(linkedSkills);
  const fileIds = unlinked(linkedFiles);
  const agentIds = unlinked(linkedAgents);
  const File = mongoose.models.File as Model<IMongoFile>;
  const Agent = mongoose.models.Agent as Model<IAgent>;
  const [keptSkills, keptFiles, keptAgents] = await Promise.all([
    filterExistingSkillIds(mongoose, skillIds, isExternalSkillId),
    fileIds.length > 0
      ? File.distinct('file_id', { file_id: { $in: fileIds }, ...tenantMatch(tenantId) })
      : [],
    agentIds.length > 0
      ? Agent.distinct('id', { id: { $in: agentIds }, ...tenantMatch(tenantId) })
      : [],
  ]);
  const deletedSkills = _.difference(skillIds, keptSkills);
  const deletedFiles = _.difference(fileIds, keptFiles);
  const deletedAgents = _.difference(agentIds, keptAgents);
  return versions.map((version) =>
    withoutDeleted(version, deletedSkills, deletedFiles, deletedAgents),
  );
}

async function getSavedVersions(
  mongoose: typeof import('mongoose'),
  agentId: string,
  tenantId?: string,
  isExternalSkillId?: AgentDeps['isExternalSkillId'],
): Promise<TInsightsAgentVersion[]> {
  const Agent = mongoose.models.Agent as Model<IAgent>;
  const settings = [..._.difference(Object.keys(Agent.schema.obj), unversioned), 'capabilities'];
  const agent = await Agent.findOne(
    { id: agentId, ...tenantMatch(tenantId) },
    {
      _id: 0,
      'versions.updatedAt': 1,
      ...Object.fromEntries(
        settings.flatMap((field) => [
          [field, 1],
          [`versions.${field}`, 1],
        ]),
      ),
    },
  ).lean<VersionSettings & { versions?: VersionSettings[] }>();
  if (!agent) return [];
  const versions = await withoutDeletedLinks(
    mongoose,
    agent.versions ?? [],
    agent,
    isExternalSkillId,
    tenantId,
  );
  const candidates = _.rangeRight(versions.length).filter((index) =>
    matchesCurrentSettings(settings, versions[index], agent),
  );
  const defaults: Record<string, unknown> = _.pick(new Agent().toObject(), settings);
  const activeIndex = _.minBy(candidates, (index) =>
    restoredDifferences(settings, { ...defaults, ...versions[index] }, agent),
  );
  return versions.map((snapshot, index) => {
    const date = snapshot?.updatedAt == null ? null : new Date(snapshot.updatedAt);
    return {
      agentId,
      version: index + 1,
      savedAt: date != null && !Number.isNaN(date.getTime()) ? date.toISOString() : null,
      active: index === activeIndex,
    };
  });
}

function bucketExpression(bucket: 'hour' | 'day', timeZone: string) {
  return {
    $dateToString: {
      format: bucket === 'hour' ? '%Y-%m-%dT%H' : '%Y-%m-%d',
      date: '$createdAt',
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
      points.set(date, emptyPoint(date));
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

function repeated(values: Iterable<string>): Set<string> {
  const seen = new Set<string>();
  const again = new Set<string>();
  for (const value of values) {
    (seen.has(value) ? again : seen).add(value);
  }
  return again;
}

function agentLabels(names: Map<string, string>): Map<string, string> {
  const shared = repeated(names.values());
  const labels = [...names].map(
    ([id, name]) => [id, shared.has(name) ? `${name} (${id.slice(-6)})` : name] as const,
  );
  const taken = repeated(labels.map(([, label]) => label));
  return new Map(
    labels.map(([id, label]) => [id, taken.has(label) ? `${names.get(id)} (${id})` : label]),
  );
}

export function createInsightsMethods(
  mongoose: typeof import('mongoose'),
  { isExternalSkillId }: Pick<AgentDeps, 'isExternalSkillId'> = {},
): InsightsMethods {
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

  async function buildInsights(
    options: InsightsOptions,
  ): Promise<{ result: TInsightsResponse; converting: ExcludedPair[] }> {
    const { Conversation, Message, Transaction, User } = models();
    const { scope, agentIds } = resolveScope(options);
    const { from, to } = resolveRange(options);
    const timeZone = validTimeZone(options.timeZone);
    const limit = Math.min(maxLimit, Math.max(1, Math.floor(options.limit ?? defaultLimit)));
    const details = options.details !== false;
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
    const earliest = details
      ? new Date(Math.min(previousFrom.getTime(), churnedActivityFrom.getTime()))
      : previousFrom;
    const reported = { ...tenant, insightsAgentId: { $in: agentIds } };

    const [converting, conversationMatch] = await Promise.all([
      scope === 'agents'
        ? clearExcludedRecords(mongoose, tenant, {
            Message: { ...reported, createdAt: { $gte: earliest, $lte: to } },
            Transaction: {
              ...reported,
              createdAt: {
                $gte: new Date(previousFrom.getTime() - replyUsageWindowMs),
                $lte: new Date(to.getTime() + replyUsageWindowMs),
              },
            },
          })
        : Promise.resolve([] as ExcludedPair[]),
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
    ]);
    /** The agents scope drops subagent threads through its stored agent; the whole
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
      scopedRecords({ ...messageMatch, ...match }, scope, agentIds);
    const transactions = (match: Record<string, unknown>) =>
      scopedRecords({ ...tenant, ...match }, scope, agentIds);

    const spendQuery = Transaction.aggregate<SpendRow>([
      ...transactions({ tokenType: { $in: ['prompt', 'completion'] }, createdAt: both }),
      {
        $group: {
          _id: { model: '$model', current: isCurrent, date: bucketKey },
          promptTokens: {
            $sum: {
              $cond: [
                { $eq: ['$tokenType', 'prompt'] },
                { $abs: { $ifNull: ['$rawAmount', 0] } },
                0,
              ],
            },
          },
          completionTokens: {
            $sum: {
              $cond: [
                { $eq: ['$tokenType', 'completion'] },
                { $abs: { $ifNull: ['$rawAmount', 0] } },
                0,
              ],
            },
          },
          cost: { $sum: { $abs: { $ifNull: ['$tokenValue', 0] } } },
          calls: sumWhen({ $eq: ['$tokenType', 'completion'] }),
        },
      },
    ]).exec();
    const findReplyModels = async (replies: Reply[]) => {
      const rows = await Transaction.aggregate<ReplyModel>([
        ...transactions({
          tokenType: 'completion',
          context: { $in: replyUsageContexts },
          conversationId: { $in: [...new Set(replies.map((reply) => reply.conversationId))] },
          messageId: { $in: replies.map((reply) => reply.messageId) },
        }),
        { $sort: { createdAt: 1, _id: 1 } },
        {
          $group: {
            _id: {
              conversationId: '$conversationId',
              user: { $convert: { input: '$user', to: 'string', onError: null, onNull: null } },
              messageId: '$messageId',
            },
            model: { $last: '$model' },
          },
        },
      ]);
      return new Map(rows.map((row) => [replyKey(row._id), row.model]));
    };
    const countReplies = async () => {
      const counts = new Map<string, TInsightsReplies>();
      if (!(await spendQuery).some(({ _id }) => _id.current)) return counts;
      const count = async (replies: Reply[]) => {
        if (replies.length === 0) return;
        const models = await findReplyModels(replies);
        for (const reply of replies) {
          const model = modelName(models.get(replyKey(reply)));
          const row = counts.get(model) ?? emptyReplies();
          counts.set(model, row);
          row.responses += 1;
          if (reply.outcome === 'completed') row.completedResponses += 1;
          if (reply.outcome === 'failed') row.failedResponses += 1;
          if (reply.outcome === 'interrupted') row.interruptedResponses += 1;
          if (reply.rating === 'thumbsUp') row.thumbsUp += 1;
          if (reply.rating === 'thumbsDown') row.thumbsDown += 1;
        }
      };
      const cursor = Message.aggregate<Reply>([
        ...messages({ createdAt: current, isCreatedByUser: false }),
        {
          $project: {
            _id: 0,
            conversationId: 1,
            user: 1,
            messageId: 1,
            outcome: responseOutcome,
            rating: responseRating,
          },
        },
        { $match: { outcome: { $ne: null } } },
      ])
        .option({ batchSize: replyBatch })
        .cursor();
      let batches: Reply[][] = [];
      let batch: Reply[] = [];
      for await (const reply of cursor) {
        batch.push(reply);
        if (batch.length < replyBatch) continue;
        batches.push(batch);
        batch = [];
        if (batches.length < replyLookups) continue;
        await Promise.all(batches.map(count));
        batches = [];
      }
      await Promise.all([...batches, batch].map(count));
      return counts;
    };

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
      repliesByModel,
      commentRows,
      agentVersions,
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
          $addFields: {
            insightsOutcome: responseOutcome,
            insightsRating: responseRating,
            insightsTag: { $ifNull: ['$feedback.tag.key', '$feedback.tag'] },
          },
        },
        {
          $group: {
            _id: { date: bucketKey, current: isCurrent, user: '$user' },
            messages: { $sum: 1 },
            totalTokens: { $sum: tokenCount },
            lastUsed: { $max: '$createdAt' },
            ...replyCounts,
          },
        },
        {
          $group: {
            _id: { date: '$_id.date', current: '$_id.current' },
            users: { $sum: 1 },
            messages: { $sum: '$messages' },
            totalTokens: { $sum: '$totalTokens' },
            lastUsed: { $max: '$lastUsed' },
            ...Object.fromEntries(
              Object.keys(replyCounts).map((field) => [field, { $sum: `$${field}` }]),
            ),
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
        ...messages({ createdAt: current, ...replyMatch }),
        { $addFields: { insightsOutcome: responseOutcome, insightsRating: responseRating } },
        {
          $group: {
            _id: { $ifNull: ['$model', ''] },
            messages: { $sum: 1 },
            totalTokens: { $sum: tokenCount },
            ...outcomeCounts,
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
      spendQuery,
      scope === 'all'
        ? Promise.all([
            User.countDocuments({ ...tenant, createdAt: current }),
            User.countDocuments({ ...tenant, createdAt: { $gte: previousFrom, $lt: from } }),
          ])
        : Promise.resolve(null),
      details
        ? Message.aggregate<ChurnedUserActivity>([
            ...messages({
              isCreatedByUser: true,
              createdAt: { $gte: churnedActivityFrom, $lte: to },
            }),
            { $group: { _id: '$user', lastSeen: { $max: '$createdAt' } } },
            { $match: { lastSeen: { $gte: churnedActivityFrom, $lte: churnedCutoff } } },
            { $sort: { lastSeen: -1, _id: 1 } },
            { $limit: limit },
          ])
        : Promise.resolve([] as ChurnedUserActivity[]),
      scope === 'agents' ? countReplies() : Promise.resolve(new Map<string, TInsightsReplies>()),
      Message.aggregate<CommentRow>([
        ...messages({
          createdAt: current,
          ...replyMatch,
          'feedback.text': { $regex: /\S/ },
        }),
        { $sort: { createdAt: -1, _id: -1 } },
        {
          $lookup: {
            from: 'conversations',
            localField: 'conversationId',
            foreignField: 'conversationId',
            as: 'chats',
          },
        },
        {
          $addFields: {
            insightsLive: {
              $in: [
                '$user',
                {
                  $map: {
                    input: {
                      $filter: {
                        input: '$chats',
                        cond: {
                          $and: [
                            { $ne: ['$$this.isTemporary', true] },
                            {
                              $eq: [
                                { $ifNull: ['$$this.tenantId', null] },
                                { $ifNull: ['$tenantId', null] },
                              ],
                            },
                          ],
                        },
                      },
                    },
                    in: '$$this.user',
                  },
                },
              ],
            },
          },
        },
        { $match: { insightsLive: true } },
        { $limit: options.commentLimit ?? INSIGHTS_COMMENT_LIMIT },
        {
          $project: {
            _id: 0,
            agentId: { $ifNull: ['$insightsAgentId', ''] },
            date: '$createdAt',
            rating: '$feedback.rating',
            tag: { $ifNull: ['$feedback.tag.key', '$feedback.tag'] },
            text: '$feedback.text',
          },
        },
      ]),
      scope === 'agents' && agentIds.length === 1
        ? getSavedVersions(mongoose, agentIds[0], options.tenantId, isExternalSkillId)
        : Promise.resolve(null),
    ]);

    const userRows: UserActivity[] = details
      ? people
          .filter((row) => row.current === 1)
          .map((row) => ({
            _id: row._id,
            messages: row.messages,
            conversations: row.conversations.filter((id) => id != null).length,
          }))
          .sort((a, b) => b.messages - a.messages || a._id.localeCompare(b._id))
          .slice(0, limit)
      : [];
    const churnedIds = churnedRows.map(({ _id }) => _id);
    const churnConverting =
      scope === 'agents' && churnedIds.length > 0
        ? await clearExcludedRecords(mongoose, tenant, {
            Message: { ...reported, user: { $in: churnedIds }, createdAt: { $lte: to } },
          })
        : [];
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
      const created = emptyPoint(key);
      line.set(key, created);
      return created;
    };
    const tallies = new Map(
      [true, false].map((window) => [
        window,
        { lastUsed: null as Date | null, categories: FEEDBACK_TAGS.map(() => 0) },
      ]),
    );
    for (const row of conversationBuckets) {
      into(row._id).conversations = row.conversations;
    }
    for (const row of messageBuckets) {
      const point = into(row._id);
      for (const field of pointCounts) {
        point[field] = row[field];
      }
      const tally = tallies.get(row._id.current);
      if (!tally) {
        continue;
      }
      if (tally.lastUsed == null || row.lastUsed > tally.lastUsed) {
        tally.lastUsed = row.lastUsed;
      }
      FEEDBACK_TAGS.forEach(({ key }, index) => {
        tally.categories[index] += row[`feedback_${key}`] ?? 0;
      });
    }
    for (const row of spendRows) {
      const point = into(row._id);
      point.cost = (point.cost ?? 0) + row.cost / creditsPerDollar;
    }
    const ordered = (line: Map<string, TInsightsPoint>) =>
      [...line.values()].sort((a, b) => a.date.localeCompare(b.date));
    const points = ordered(timeline);
    const previousPoints = ordered(previousLine);
    const total = (line: TInsightsPoint[], key: PointCount) =>
      line.reduce((sum, row) => sum + row[key], 0);

    const spend = (wanted: boolean) => {
      const rows = spendRows.filter(({ _id }) => _id.current === wanted);
      return rows.length > 0
        ? rows.reduce((total, row) => total + row.cost, 0) / creditsPerDollar
        : null;
    };
    const summarize = (line: TInsightsPoint[], wanted: boolean): TInsightsSummary => {
      const tally = tallies.get(wanted);
      return {
        totalUsers: people.reduce((total, row) => total + (wanted ? row.current : row.previous), 0),
        totalConversations: total(line, 'conversations'),
        totalMessages: total(line, 'messages'),
        totalTokens: total(line, 'totalTokens'),
        totalResponses: total(line, 'responses'),
        completedResponses: total(line, 'completedResponses'),
        failedResponses: total(line, 'failedResponses'),
        interruptedResponses: total(line, 'interruptedResponses'),
        totalCost: spend(wanted),
        newUsers: newUsers?.[wanted ? 0 : 1] ?? null,
        lastUsed: tally?.lastUsed?.toISOString() ?? null,
        feedback: {
          thumbsUp: total(line, 'thumbsUp'),
          thumbsDown: total(line, 'thumbsDown'),
          categories: FEEDBACK_TAGS.map(({ key }, index) => ({
            key,
            count: tally?.categories[index] ?? 0,
          })),
        },
      };
    };

    const agentNames = new Map((options.agents ?? []).map((agent) => [agent.id, agent.name]));
    const listed = new Map<string, TInsightsModel>();
    const modelRow = (model: string) => {
      const existing = listed.get(model);
      if (existing) {
        return existing;
      }
      const created: TInsightsModel = {
        model,
        messages: 0,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        cost: null,
      };
      listed.set(model, created);
      return created;
    };
    const spent = spendRows.filter(({ _id }) => _id.current);
    /** Recorded spend names the model that ran; without transactions, fall back to the
     *  responses, whose model is the agent id for agent conversations. */
    for (const row of spent) {
      const target = modelRow(row._id.model ?? '');
      target.messages += row.calls;
      target.promptTokens += row.promptTokens;
      target.completionTokens += row.completionTokens;
      target.totalTokens += row.promptTokens + row.completionTokens;
      target.cost = (target.cost ?? 0) + row.cost / creditsPerDollar;
    }
    if (spent.length === 0) {
      for (const { _id, messages: count, totalTokens, ...replies } of responseModels) {
        Object.assign(modelRow(_id ?? ''), {
          messages: count,
          completionTokens: totalTokens,
          totalTokens,
          ...(scope === 'agents' && { replies }),
        });
      }
    }
    for (const [model, replies] of repliesByModel) {
      modelRow(model).replies = replies;
    }
    const labels = agentLabels(agentNames);
    const modelRows = [...listed.values()]
      .sort(
        (a, b) =>
          (b.cost ?? 0) - (a.cost ?? 0) ||
          b.promptTokens - a.promptTokens ||
          b.messages - a.messages ||
          (b.replies?.responses ?? 0) - (a.replies?.responses ?? 0) ||
          a.model.localeCompare(b.model),
      )
      .slice(0, limit)
      .map(
        (row): TInsightsModel => ({
          ...row,
          model: spent.length > 0 ? row.model : (labels.get(row.model) ?? row.model),
          ...(scope === 'agents' && { replies: row.replies ?? emptyReplies() }),
        }),
      );

    const heatmap = Array.from({ length: 7 }, () => Array<number>(24).fill(0));
    for (const cell of heatmapCells) {
      const [day, hour] = cell._id.split('-').map(Number);
      if (day >= 1 && day <= 7 && hour >= 0 && hour < 24) {
        heatmap[day - 1][hour] = cell.messages;
      }
    }

    const toUser = (row: UserActivity) => ({
      userId: row._id,
      name: userName(users.get(row._id)),
      email: users.get(row._id)?.email ?? '',
      conversations: row.conversations,
      messages: row.messages,
    });
    const churnedById = new Map(churnedSummaries.map((row) => [row._id, row]));
    const summary = summarize(points, true);

    return {
      converting: [...converting, ...churnConverting],
      result: {
        scope,
        agents: options.agents ?? [],
        range: { from: from.toISOString(), to: to.toISOString(), bucket },
        details,
        summary,
        previous: summarize(previousPoints, false),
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
        quality: {
          responses: summary.totalResponses,
          errors: summary.failedResponses,
          positive: summary.feedback.thumbsUp,
          negative: summary.feedback.thumbsDown,
        },
        comments: commentRows.map((row) => ({
          agentId: row.agentId,
          agentName: labels.get(row.agentId) ?? row.agentId,
          date: row.date.toISOString(),
          rating: row.rating,
          tag: feedbackTag(row.tag),
          text: row.text,
        })),
        ...(agentVersions != null && { agentVersions }),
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
      },
    };
  }

  async function getInsights(options: InsightsOptions = {}): Promise<TInsightsResponse> {
    const haveConverted = async (chats: ExcludedPair[]) =>
      chats.length > 0 &&
      (await models().Conversation.exists({
        ...tenantMatch(options.tenantId),
        isTemporary: true,
        $or: chats,
      })) != null;
    let build = await buildInsights(options);
    for (let left = maxRebuilds; await haveConverted(build.converting); left -= 1) {
      if (left === 0) {
        throw new Error('Chats kept becoming temporary while the Insights report was built');
      }
      build = await buildInsights(options);
    }
    return build.result;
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
            ...scopedRecords(
              { ...messageMatch, createdAt: { $gte: from, $lte: to } },
              scope,
              agentIds,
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
            ...scopedRecords({ ...messageMatch, isCreatedByUser: true }, scope, agentIds),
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

import type { TFeedbackRating, TFeedbackTagKey } from '../feedback';

export type InsightsRange = '24h' | '7d' | '30d' | 'custom';
/** `all` is every conversation in the tenant, for administrators; `agents` is the activity of
 *  the agents the viewer may see insights for. */
export type InsightsScope = 'all' | 'agents';

export const INSIGHTS_MAX_RANGE_DAYS = 30;
export const INSIGHTS_COMMENT_LIMIT = 20;
export const INSIGHTS_COMMENT_LIMIT_MAX = 100;
export const INSIGHTS_VERSION_MARKER_LIMIT = 5;
export const INSIGHTS_SEARCH_MIN_LENGTH = 3;
export const INSIGHTS_SEARCH_MAX_LENGTH = 200;
export const INSIGHTS_AGENT_ID_MAX_LENGTH = 256;
export type TInsightsParams = {
  range?: InsightsRange;
  fromTimestamp?: string;
  toTimestamp?: string;
  timeZone?: string;
  scope?: InsightsScope;
  agentIds?: string[];
};

export type TInsightsConversationsParams = TInsightsParams & {
  search?: string;
  page?: number;
  pageSize?: number;
};

export type TInsightsAgent = {
  id: string;
  name: string;
  /** The agent's avatar URL, when it has one. */
  avatar?: string;
};

export type TInsightsAgentVersion = {
  agentId: string;
  version: number;
  savedAt: string | null;
  active: boolean;
};

export type TInsightsResponseOutcomes = {
  completedResponses: number;
  failedResponses: number;
  interruptedResponses: number;
};

export type TInsightsFeedback = {
  thumbsUp: number;
  thumbsDown: number;
  categories: { key: TFeedbackTagKey; count: number }[];
};

export type TInsightsReplies = TInsightsResponseOutcomes & {
  responses: number;
  thumbsUp: number;
  thumbsDown: number;
};

/** One bucket of the timeline: a day, or an hour for the 24 hour range. */
export type TInsightsPoint = TInsightsReplies & {
  date: string;
  conversations: number;
  users: number;
  messages: number;
  totalTokens: number;
  cost: number | null;
};

export type TInsightsUser = {
  userId: string;
  name: string;
  email: string;
  conversations: number;
  messages: number;
};

export type TInsightsChurnedUser = TInsightsUser & {
  firstSeen: string;
  lastSeen: string;
};

export type TInsightsConversation = {
  conversationId: string;
  title: string;
  agentId: string;
  agentName: string;
  endpoint: string;
  model: string;
  date: string;
  userId: string;
  name: string;
  email: string;
  firstMessage: string;
  messages: number;
  totalTokens: number;
};

export type TInsightsSummary = TInsightsResponseOutcomes & {
  totalUsers: number;
  totalConversations: number;
  totalMessages: number;
  totalTokens: number;
  totalResponses: number;
  /** Spend in USD from recorded transactions; `null` when none were recorded. */
  totalCost: number | null;
  /** Accounts created in the period; only for the `all` scope. */
  newUsers: number | null;
  lastUsed: string | null;
  feedback: TInsightsFeedback;
};

export type TInsightsModel = {
  model: string;
  messages: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cost: number | null;
  replies?: TInsightsReplies;
};

export type TInsightsEndpoint = {
  endpoint: string;
  conversations: number;
};

export type TInsightsAgentStats = TInsightsAgent & {
  conversations: number;
  users: number;
};

export type TInsightsQuality = {
  responses: number;
  errors: number;
  positive: number;
  negative: number;
};

export type TInsightsComment = {
  agentId: string;
  agentName: string;
  date: string;
  rating: TFeedbackRating;
  tag: TFeedbackTagKey | null;
  text: string;
};

export type TInsightsResponse = {
  scope: InsightsScope;
  agents: TInsightsAgent[];
  range: { from: string; to: string; bucket: 'hour' | 'day' };
  details?: boolean;
  summary: TInsightsSummary;
  previous: TInsightsSummary;
  timeline: TInsightsPoint[];
  /** The comparison window's buckets, oldest first, so bucket i pairs with `timeline[i]`. */
  previousTimeline: TInsightsPoint[];
  models: TInsightsModel[];
  endpoints: TInsightsEndpoint[];
  topAgents: TInsightsAgentStats[];
  /** Messages people sent, by weekday (0 is Sunday) then hour, in the viewer's time zone. */
  heatmap: number[][];
  quality: TInsightsQuality;
  comments: TInsightsComment[];
  agentVersions?: TInsightsAgentVersion[];
  topUsers: TInsightsUser[];
  churnedUsers: TInsightsChurnedUser[];
};

export type TInsightsSelectionResponse = {
  selectionRequired: true;
  agents: TInsightsAgent[];
};

export type TInsightsConversationsResponse = {
  conversations: TInsightsConversation[];
  page: number;
  pageSize: number;
  pages: number;
  total: number;
};

export type TInsightsAccessResponse = {
  access: boolean;
  /** The scopes this viewer can read, most inclusive first. */
  scopes: InsightsScope[];
};

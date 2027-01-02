export const usageKinds = ['skill', 'prompt', 'mcp', 'agent'] as const;
export type UsageKind = (typeof usageKinds)[number];
export type UsageDays = 7 | 30 | 90;

export type UsageTotals = {
  uses: number;
  users: number;
  failed: number;
  lastUsed: string | null;
};

export type ItemUsage = UsageTotals & {
  daily: { date: string; uses: number; failed: number }[];
};

export type UsageItem = { kind: UsageKind; itemId: string; name: string };
export type UsageRow = UsageItem & UsageTotals;
export type UsageDetail = UsageItem &
  (
    | (ItemUsage & { limited: false; partial: boolean })
    | (Pick<UsageTotals, 'uses' | 'users'> & { limited: true })
  );

export type UsagePeriod = ({ days: UsageDays } | { fromTimestamp: string; toTimestamp: string }) & {
  scope?: 'agents';
  agentIds?: string;
};
export type UsageComparison = UsagePeriod & {
  kind?: UsageKind;
  page?: number;
  order?: 'asc' | 'desc';
};
export type UsagePage = { items: UsageRow[]; page: number; hasMore: boolean };
/** Why a tool call gave no result. `exit` stands apart: a command often ends that way on purpose. */
export const toolCauses = ['failed', 'timeout', 'empty', 'unstarted', 'exit'] as const;
export type ToolCause = (typeof toolCauses)[number];
/** What kind of error ended a call, as far as the error says. `other` is every error not named here. */
export const toolFaults = [
  'auth',
  'denied',
  'rate',
  'network',
  'input',
  'busy',
  'space',
  'other',
] as const;
export type ToolFault = (typeof toolFaults)[number];
/** The reasons of a doubtful rating that point to something an administrator can change. */
export const toolDoubts = ['cut_off', 'nothing_relevant', 'wrong_target'] as const;
export type ToolDoubt = (typeof toolDoubts)[number];
/** Stands for every tool name the agent does not have. No real tool can have this name. */
export const UNKNOWN_TOOL = '?';
/** The combined calls outside the selected agent's saved tools. */
export const OTHER_TOOLS = '*';

export type ToolResults = Record<ToolCause, number> & {
  name: string;
  uses: number;
  users?: number | null;
};
export type ToolResultsParams = UsagePeriod & { page?: number; order?: 'count' | 'share' };
export type ToolResultsPage = {
  items: ToolResults[];
  page?: number;
  hasMore: boolean;
  partial: boolean;
};
/** What calls have in common that missed. The last two come from the check of a result. */
export const fixReasons = [
  'auth',
  'denied',
  'rate',
  'network',
  'input',
  'busy',
  'space',
  'timeout',
  'unknown_tool',
  'cut_off',
  'off_topic',
] as const;
export type FixReason = (typeof fixReasons)[number];

/** Calls that missed for one reason in one place: an agent, else one tool, else a server. */
export type ToolFix = {
  reason: FixReason;
  /** The calls that missed for this reason. */
  count: number;
  /** All calls of the place in the period, or the checked ones when a check gave the reason. */
  calls: number;
  /** The MCP server, by its configured name. Absent for a tool of LibreChat. */
  server?: string;
  /** Absent when several tools of the server miss, or when the agent has no such tool. */
  tool?: string;
  /** How many tools of the place miss. */
  tools: number;
  /** The agent that nearly all of these calls come from, though others use the tool more. */
  agent?: { id: string; name: string };
  /** How many agents these calls come from. Deleted agents are left out. */
  agents?: number;
  /** Whether that is every agent that uses the tool or server. */
  every?: boolean;
  /** The day of the first such call, when there were calls on earlier days of the period. */
  since?: string;
};
export type ToolFixes = {
  /** Whether the selected agent can be opened in the workspace editor. */
  canOpenAgent?: boolean;
  items: (ToolFix | { reason: 'other'; count: number; calls: number; agent?: never })[];
  /** Whether results are checked, so that reasons from the check can appear. */
  checked: boolean;
  partial: boolean;
  /** How many days a line needs, when the period has fewer and so cannot have a line. */
  minDays?: number;
};
export type UsageSection = {
  kind: UsageKind;
  uses: number;
  limited?: boolean;
  users?: number;
  failed?: number;
  items?: UsageRow[];
  daily?: { date: string; uses: number }[];
  /** A selected agent with neither runs nor tool results in the period. */
  empty?: 'older' | 'expired' | 'outside' | 'unavailable';
};

export type FullUsageSection = ItemUsage &
  Pick<UsageSection, 'empty'> & {
    kind: UsageKind;
    items: UsageRow[];
  };

/** A check of whether a tool call's result delivers what its label says. Never holds text of either. */
export interface ToolRating {
  verdict: 'yes' | 'partly' | 'no';
  /** The chance that the result delivers in full, from 0 to 1. Absent when the check gives none. */
  probability?: number;
  reason?: 'cut_off' | 'nothing_relevant' | 'only_part' | 'wrong_target' | 'other';
  /** The reader said that the result is fine. The verdict of the check stays as it was. */
  accepted?: boolean;
}

/** Payload of `StepEvents.ON_TOOL_RATING`. It follows the close of the step, so nothing waits for it. */
export interface ToolRatingEvent {
  /** The run step of the call. */
  id: string;
  rating: ToolRating;
}

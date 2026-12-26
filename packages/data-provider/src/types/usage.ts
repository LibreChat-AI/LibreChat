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

export type UsagePeriod = { days: UsageDays } | { fromTimestamp: string; toTimestamp: string };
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

export type ToolResults = Record<ToolCause, number> &
  Pick<UsageTotals, 'uses' | 'users'> & { name: string };
export type ToolResultsParams = UsagePeriod & { page?: number; order?: 'count' | 'share' };
export type ToolResultsPage = {
  items: ToolResults[];
  page: number;
  hasMore: boolean;
  partial: boolean;
};
export type UsageSection = ItemUsage & { kind: UsageKind; items: UsageRow[] };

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

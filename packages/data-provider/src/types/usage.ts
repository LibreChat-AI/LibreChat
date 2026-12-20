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
export type UsageSection = ItemUsage & { kind: UsageKind; items: UsageRow[] };

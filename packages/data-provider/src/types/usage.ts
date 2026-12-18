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

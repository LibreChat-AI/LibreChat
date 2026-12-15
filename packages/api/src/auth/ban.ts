/** Missing records have no ban. Malformed stored expirations fail closed. */
export function getBanDeadline(record: unknown): number | undefined {
  if (record == null) return undefined;
  const value = typeof record === 'object' && 'expiresAt' in record ? record.expiresAt : undefined;
  const expiresAt = typeof value === 'number' || typeof value === 'string' ? Number(value) : NaN;
  return Number.isFinite(expiresAt) && expiresAt > 0 ? expiresAt : Infinity;
}

export function isActiveBan(record: unknown, now: number = Date.now()): boolean {
  return (getBanDeadline(record) ?? 0) > now;
}

export async function checkStoredAccountBan(
  id: string,
  { enabled, getBan }: { enabled: boolean; getBan: (id: string) => Promise<unknown> },
): Promise<boolean> {
  return enabled && isActiveBan(await getBan(id));
}

import type { UsageKind } from 'librechat-data-provider';
import { tenantPartition, resolveTenantScope } from '~/tenant/policy';
import { createUsageModel } from '~/models/usage';
import logger from '~/config/winston';

export function usagePartition(tenantId: string | undefined): string | null {
  const active = tenantPartition(resolveTenantScope('Item usage'));
  if ((active != null && active !== tenantId) || tenantId === '') {
    throw new Error('Invalid item usage scope');
  }
  return tenantId ?? null;
}

export async function purgeUsage(
  mongoose: typeof import('mongoose'),
  kind: UsageKind,
  ids: Array<string | import('mongoose').Types.ObjectId>,
  tenantId: string | null,
): Promise<void> {
  if (!ids.length || !mongoose.models.ItemUsage) return;
  try {
    await createUsageModel(mongoose).deleteMany({
      tenantId: usagePartition(tenantId ?? undefined),
      kind,
      itemId: { $in: ids.map(String) },
    });
  } catch {
    // Cleanup must never strand permissions or prevent erasure. Reads already
    // require a live item and the TTL bounds any rows left after an outage.
    logger.warn('[usage] Failed to purge deleted item usage', { kind });
  }
}

export async function purgeByTenant(
  mongoose: typeof import('mongoose'),
  kind: 'mcp' | 'prompt',
  rows: Array<{ _id: import('mongoose').Types.ObjectId; tenantId?: string }>,
): Promise<void> {
  const groups = new Map<string | null, string[]>();
  for (const { _id, tenantId } of rows) {
    const key = tenantId ?? null;
    const ids = groups.get(key) ?? [];
    ids.push(String(_id));
    groups.set(key, ids);
  }
  for (const [tenant, ids] of groups) await purgeUsage(mongoose, kind, ids, tenant);
}

import { isReservedTenantId, SYSTEM_TENANT_ID } from '@librechat/data-schemas';
import type { StoredResponseRecord } from '@librechat/data-schemas';

/** Legacy persisted tenantless rows use missing, null or empty values. */
export function responseTenantId(value: string | null | undefined): string | undefined {
  return value || undefined;
}

/** Internal partition sentinels never acquire response execution authority. */
export function isResponseTenantId(value: unknown): value is string | null | undefined {
  return (
    value == null ||
    (typeof value === 'string' && value !== SYSTEM_TENANT_ID && !isReservedTenantId(value))
  );
}

/** The process recorded with a run. A channel settles its own lost runs, so they record none. */
export async function responseProcessId(
  record: Pick<StoredResponseRecord, 'requestKey'>,
  processId?: () => Promise<string | undefined>,
): Promise<string | undefined> {
  return record.requestKey.startsWith('channel:') ? undefined : processId?.();
}

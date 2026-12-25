import {
  getTenantId,
  getUserId,
  isReservedTenantId,
  SYSTEM_TENANT_ID,
} from '@librechat/data-schemas';

/** Whose sessions a run may reach. An install without tenants has no `tenantId`. */
export interface SessionOwner {
  id: string;
  tenantId?: string;
}

export function getSessionOwner(
  user: { id?: string; tenantId?: string | null } | null | undefined,
): SessionOwner | undefined {
  if (!user?.id) return;
  const tenantId = user.tenantId || undefined;
  if (tenantId === SYSTEM_TENANT_ID || isReservedTenantId(tenantId)) return;
  return { id: user.id, tenantId };
}

/** Whether the current request still belongs to this owner, in the same tenant or in none. */
export function isSessionOwner({ id, tenantId }: SessionOwner): boolean {
  return getUserId() === id && getTenantId() === tenantId;
}

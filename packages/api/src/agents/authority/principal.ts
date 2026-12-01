/** The user whose authority a run exercises. */
export interface ExecutionPrincipal {
  readonly userId: string;
  readonly tenantId?: string;
  readonly role?: string;
}

/**
 * The principal of the user a request authenticated, or of an owner the server loaded. Only
 * such a user may be passed: the object a run carries for templates and display has no tenant
 * on purpose, and a principal read from it would be in no tenant. Undefined without an id.
 */
export function actingPrincipal(
  user: { id?: string | null; tenantId?: string | null } | null | undefined,
): ExecutionPrincipal | undefined {
  if (typeof user?.id !== 'string' || user.id === '') return;
  return Object.freeze({ userId: user.id, ...(user.tenantId ? { tenantId: user.tenantId } : {}) });
}

/**
 * Whether the principal is the identity's owner in the identity's tenant. No principal owns
 * nothing, so a run whose host named none is refused, never checked by its user id alone.
 */
export function owns(
  principal: ExecutionPrincipal | undefined,
  identity: { ownerId: string; tenantId?: string | null },
): principal is ExecutionPrincipal {
  return (
    principal != null &&
    principal.userId === identity.ownerId &&
    (principal.tenantId ?? null) === (identity.tenantId ?? null)
  );
}

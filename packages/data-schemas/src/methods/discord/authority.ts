import { getTenantId, SYSTEM_TENANT_ID } from '~/config/tenantContext';
import { isResponseScopeClosed } from '../responseScope';
import { createUserModel } from '~/models/user';

export function tenant(): string | undefined {
  const id = getTenantId();
  if (id === SYSTEM_TENANT_ID) throw new TypeError('Discord application requires tenant scope');
  return id || undefined;
}
export async function active(
  db: typeof import('mongoose'),
  userId: string,
  tenantId?: string,
): Promise<boolean> {
  if (!db.isValidObjectId(userId)) return false;
  const [user, closed] = await Promise.all([
    createUserModel(db)
      .exists({
        _id: userId,
        tenantId: tenantId ?? { $in: [null, ''] },
        agentTriggerDeletionStartedAt: { $exists: false },
      })
      .read('primary'),
    isResponseScopeClosed(db, { userId, tenantId }, ''),
  ]);
  return user != null && !closed;
}

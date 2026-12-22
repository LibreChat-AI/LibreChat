import { responseScopeKeys, isResponseScopeClosed } from '../responseScope';
import { getTenantId, SYSTEM_TENANT_ID } from '~/config/tenantContext';
import { createResponseScopeModel } from '~/models/responseScope';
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

/** Return each eligible owner's actual tenant. An application must match both values. */
export async function activeDiscordOwners(
  db: typeof import('mongoose'),
  owners: { createdBy: string; tenantId?: string }[],
): Promise<Map<string, string | undefined>> {
  const valid = owners.filter(({ createdBy }) => db.isValidObjectId(createdBy));
  if (!valid.length) return new Map();
  const keys = new Map(
    valid.map(({ createdBy, tenantId }) => {
      const partition = tenantId || undefined;
      return [
        JSON.stringify([createdBy, partition]),
        responseScopeKeys({ userId: createdBy, tenantId: partition }, ''),
      ] as const;
    }),
  );
  const [users, closed] = await Promise.all([
    createUserModel(db)
      .find({
        _id: { $in: valid.map((row) => row.createdBy) },
        agentTriggerDeletionStartedAt: { $exists: false },
      })
      .select('_id tenantId')
      .read('primary')
      .lean(),
    createResponseScopeModel(db)
      .find({
        _id: { $in: [...keys.values()].flat() },
        $or: [{ closed: true }, { expiredAt: { $lte: new Date() } }],
      })
      .select('_id')
      .read('primary')
      .lean(),
  ]);
  const denied = new Set(closed.map((row) => row._id));
  const active = new Map<string, string | undefined>();
  for (const user of users) {
    const id = String(user._id);
    const partition = user.tenantId || undefined;
    const checks = keys.get(JSON.stringify([id, partition]));
    if (checks && checks.every((key) => !denied.has(key))) active.set(id, partition);
  }
  return active;
}

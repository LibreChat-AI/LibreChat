import type { ResponseOwner } from '~/models/response';
import { responseScopeKeys, initializeResponseScopes } from './responseScope';
import { getTenantId, SYSTEM_TENANT_ID } from '~/config/tenantContext';
import { createResponseScopeModel } from '~/models/responseScope';

export function assertChannelOwner(owner: ResponseOwner): void {
  const current = getTenantId() || undefined;
  if (
    !owner.userId ||
    owner.tenantId === SYSTEM_TENANT_ID ||
    (current && current !== SYSTEM_TENANT_ID && current !== (owner.tenantId || undefined))
  )
    throw new TypeError('Channel owner does not match authenticated scope');
}

async function hasAnchor(
  mongoose: typeof import('mongoose'),
  owner: ResponseOwner,
  closed: boolean,
): Promise<boolean> {
  const [key] = responseScopeKeys(owner, '');
  const anchor = await createResponseScopeModel(mongoose)
    .exists({ _id: key, closed })
    .read('primary');
  return anchor != null;
}

/** Whether the account was deleted. Closing is final and comes before the account's rows are
 * erased, so a writer that stores its row first and then finds the account open was in time. */
export async function isChannelOwnerClosed(
  mongoose: typeof import('mongoose'),
  owner: ResponseOwner,
): Promise<boolean> {
  return hasAnchor(mongoose, owner, true);
}

/** For a channel's creator, whose account has an anchor since the channel was stored. */
export async function isChannelOwnerOpen(
  mongoose: typeof import('mongoose'),
  owner: ResponseOwner,
): Promise<boolean> {
  return hasAnchor(mongoose, owner, false);
}

/** Whether the account may store something now. Creates its anchor, which later checks rely on. */
export async function openChannelOwner(
  mongoose: typeof import('mongoose'),
  owner: ResponseOwner,
): Promise<boolean> {
  assertChannelOwner(owner);
  await initializeResponseScopes(mongoose, [responseScopeKeys(owner, '')[0]]);
  return isChannelOwnerOpen(mongoose, owner);
}

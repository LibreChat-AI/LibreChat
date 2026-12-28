import { request } from 'librechat-data-provider';

/** The account whose choices and last conversation this browser's storage holds. */
export const STORAGE_OWNER_KEY = 'librechat-storage-owner';

/** Returns whether shared browser storage is already claimed by a different account. */
export function isLocalStorageOwnedByAnotherUser(userId?: string | null): boolean {
  if (!userId) {
    return false;
  }
  try {
    const owner = localStorage.getItem(STORAGE_OWNER_KEY);
    return owner != null && owner !== userId;
  } catch {
    return false;
  }
}

/**
 * Returns whether this tab is allowed to write account-scoped browser storage.
 * Once another account claims shared storage in another tab, this tab stops writing drafts,
 * tool/MCP choices, and last-conversation settings (including during teardown) so departing
 * edits cannot overwrite or delete the active account's storage.
 */
export function canWriteAccountStorage(): boolean {
  const tabUserId =
    request?.getAuthStorageOwnerUserId?.() ?? request?.getAuthSessionIdentity?.()?.userId;
  if (!tabUserId) {
    return true;
  }
  return !isLocalStorageOwnedByAnotherUser(tabUserId);
}

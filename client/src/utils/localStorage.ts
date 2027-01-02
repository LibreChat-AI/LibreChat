import { v4 } from 'uuid';
import { LocalStorageKeys, isRetiredEndpoint } from 'librechat-data-provider';
import type { TConversation } from 'librechat-data-provider';
import {
  STORAGE_OWNER_KEY,
  canWriteAccountStorage,
  isLocalStorageOwnedByAnotherUser,
} from './storageOwner';
import { PRODUCT_SESSION_END_EVENT, PRODUCT_SESSION_KEY_PREFIX } from './productSession';
import { FILE_SEARCH_CHOICE_PREFIX, clearFileSearchChoices } from './choices';
import { VIEWED_BRANCHES_PREFIX } from './branch';
import { resumeAutoSignIn } from './logout';

export { canWriteAccountStorage, isLocalStorageOwnedByAnotherUser };

export const FILE_SEARCH_UPLOAD_PREFIX = 'file-search-upload:';
export const COMPOSER_CONTEXT_PREFIX = 'librechat-composer-context:';
export const PARKED_DRAFTS_PREFIX = 'librechat-parked-drafts:';
/** Choices that outlive a sign-out for the same account but do not pass to another one. */
const ACCOUNT_CHOICE_PREFIXES = [
  LocalStorageKeys.LAST_WEB_SEARCH_TOGGLE_,
  LocalStorageKeys.LAST_FILE_SEARCH_TOGGLE_,
  LocalStorageKeys.LAST_ARTIFACTS_TOGGLE_,
  LocalStorageKeys.LAST_SKILLS_TOGGLE_,
  LocalStorageKeys.PIN_MCP_,
  LocalStorageKeys.LAST_AGENT_PROVIDER,
  LocalStorageKeys.LAST_AGENT_MODEL,
  LocalStorageKeys.LAST_PROMPT_CATEGORY,
  VIEWED_BRANCHES_PREFIX,
];

export function getLocalStorageItems() {
  const items = {
    lastSelectedModel: localStorage.getItem(LocalStorageKeys.LAST_MODEL) ?? '',
    lastSelectedTools: localStorage.getItem(LocalStorageKeys.LAST_TOOLS) ?? '',
    lastConversationSetup: localStorage.getItem(LocalStorageKeys.LAST_CONVO_SETUP + '_0') ?? '',
  };

  const lastSelectedModel = items.lastSelectedModel
    ? (JSON.parse(items.lastSelectedModel) as Record<string, string | undefined> | null)
    : {};
  const lastSelectedTools = items.lastSelectedTools
    ? (JSON.parse(items.lastSelectedTools) as string[] | null)
    : [];
  const lastConversationSetup = items.lastConversationSetup
    ? (JSON.parse(items.lastConversationSetup) as Partial<TConversation> | null)
    : {};

  return {
    lastSelectedModel,
    lastSelectedTools,
    lastConversationSetup:
      isRetiredEndpoint(lastConversationSetup?.endpoint) ||
      isRetiredEndpoint(lastConversationSetup?.endpointType)
        ? null
        : lastConversationSetup,
  };
}

/** Draft words that storage had no room to move to their key, by that key, while the page is
 *  open. `drafts.ts` reads and writes them; they go wherever stored drafts are dropped. */
export const unstoredDrafts = new Map<string, string>();

/** The account the words in `unstoredDrafts` were typed under. */
let heldFor: string | undefined;

/** Drops every composer draft. These hold whatever the user typed, and a paste held as a file
 * keeps its entire text in the files draft, so they outlive a sign-out and the browser tab keeps
 * its identity across an in-app account switch: the ordinary draft restore could otherwise hand
 * the next account the previous one's writing. Called on the way out of a session rather than only
 * on the way in, because a social sign-in returns through the silent refresh and never passes the
 * login mutation at all. */
export function clearComposerDraftStorage() {
  clearFileSearchChoices();
  unstoredDrafts.clear();
  try {
    Object.keys(sessionStorage).forEach((key) => {
      if (key.startsWith(COMPOSER_CONTEXT_PREFIX) || key.startsWith(PARKED_DRAFTS_PREFIX)) {
        sessionStorage.removeItem(key);
      }
    });
  } catch {
    // Ignore blocked sessionStorage
  }
  Object.keys(localStorage).forEach((key) => {
    if (
      key.startsWith(LocalStorageKeys.FILES_DRAFT) ||
      key.startsWith(LocalStorageKeys.TEXT_DRAFT) ||
      key.startsWith(FILE_SEARCH_UPLOAD_PREFIX) ||
      key.startsWith(FILE_SEARCH_CHOICE_PREFIX)
    ) {
      localStorage.removeItem(key);
    }
  });
}

export function clearLocalStorage(skipFirst?: boolean) {
  /** Ahead of `skipFirst`: that exception exists to preserve the first pane's settings, and a
   * shared browser is no place to make an exception for someone else's writing. */
  clearComposerDraftStorage();
  /** Lets the tracking provider report the final checkpoint while the records still exist. */
  window.dispatchEvent(new Event(PRODUCT_SESSION_END_EVENT));
  /** Product sessions that are not shared across tabs live in this tab's `sessionStorage`. */
  Object.keys(sessionStorage).forEach((key) => {
    if (key.startsWith(PRODUCT_SESSION_KEY_PREFIX)) sessionStorage.removeItem(key);
  });
  const keys = Object.keys(localStorage);
  keys.forEach((key) => {
    if (skipFirst === true && key.endsWith('0')) {
      return;
    }
    if (
      key.startsWith(LocalStorageKeys.LAST_MCP_) ||
      key.startsWith(LocalStorageKeys.LAST_CODE_TOGGLE_) ||
      key.startsWith(LocalStorageKeys.LAST_MEMORY_TOGGLE_) ||
      key.startsWith(LocalStorageKeys.AGENT_ID_PREFIX) ||
      key.startsWith(LocalStorageKeys.LAST_CONVO_SETUP) ||
      key.startsWith(PRODUCT_SESSION_KEY_PREFIX) ||
      key === LocalStorageKeys.LAST_SPEC ||
      key === LocalStorageKeys.LAST_TOOLS ||
      key === LocalStorageKeys.LAST_MODEL ||
      key === LocalStorageKeys.FILES_TO_DELETE ||
      /** A permissive code approval default belongs to the account that chose it, not to
       * whoever signs in next on a shared browser. */
      key === LocalStorageKeys.LAST_CODE_APPROVAL_MODE
    ) {
      localStorage.removeItem(key);
    }
  });
}

/** An explicit sign-in replaces the session even for the same person. A refresh
 * can renew the hint cookie's expiry without changing this marker. */
const STORAGE_SESSION_KEY = 'librechat-storage-session';

export function getStorageSession(): string | null {
  try {
    return localStorage.getItem(STORAGE_SESSION_KEY);
  } catch {
    return null;
  }
}

/**
 * Records the signed-in account as the owner of this browser's stored choices, dropping those of a
 * different previous owner. Returns whether the owner changed. The same account signing in again
 * keeps everything, and storage without a recorded owner is adopted as it is.
 */
export function claimLocalStorage(userId?: string | null, options?: { signIn: boolean }): boolean {
  if (!userId) {
    return false;
  }
  /* Held words are this tab's: another tab may have claimed storage first, wiping nothing here. */
  if (heldFor !== undefined && heldFor !== userId) {
    unstoredDrafts.clear();
  }
  heldFor = userId;
  resumeAutoSignIn(options?.signIn === true);
  if (options?.signIn) {
    try {
      localStorage.setItem(STORAGE_SESSION_KEY, v4());
    } catch {
      /** A full store must not prevent the owner switch from freeing space. */
    }
  }
  try {
    const owner = localStorage.getItem(STORAGE_OWNER_KEY);
    if (owner === userId) {
      return false;
    }
    const changed = owner != null;
    if (changed) {
      clearLocalStorage();
      Object.keys(localStorage).forEach((key) => {
        if (ACCOUNT_CHOICE_PREFIXES.some((prefix) => key.startsWith(prefix))) {
          localStorage.removeItem(key);
        }
      });
    }
    localStorage.setItem(STORAGE_OWNER_KEY, userId);
    return changed;
  } catch {
    /** Blocked or full storage must not stop a sign-in. */
    return false;
  }
}

export function clearAllConversationStorage() {
  unstoredDrafts.clear();
  try {
    Object.keys(sessionStorage).forEach((key) => {
      if (key.startsWith(COMPOSER_CONTEXT_PREFIX) || key.startsWith(PARKED_DRAFTS_PREFIX)) {
        sessionStorage.removeItem(key);
      }
    });
  } catch {
    // Ignore blocked sessionStorage
  }
  const keys = Object.keys(localStorage);
  keys.forEach((key) => {
    if (
      key.startsWith(LocalStorageKeys.LAST_MCP_) ||
      key.startsWith(LocalStorageKeys.LAST_CODE_TOGGLE_) ||
      key.startsWith(LocalStorageKeys.LAST_MEMORY_TOGGLE_) ||
      key.startsWith(LocalStorageKeys.TEXT_DRAFT) ||
      key.startsWith(LocalStorageKeys.AGENT_ID_PREFIX) ||
      key.startsWith(LocalStorageKeys.LAST_CONVO_SETUP) ||
      key.startsWith(VIEWED_BRANCHES_PREFIX) ||
      key === LocalStorageKeys.LAST_SPEC ||
      key === LocalStorageKeys.LAST_MODEL ||
      key === LocalStorageKeys.LAST_TOOLS
    ) {
      localStorage.removeItem(key);
    }
  });
}

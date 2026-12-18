import { LocalStorageKeys, isRetiredEndpoint } from 'librechat-data-provider';
import type { TConversation } from 'librechat-data-provider';
import { PRODUCT_SESSION_END_EVENT, PRODUCT_SESSION_KEY_PREFIX } from './productSession';
import { FILE_SEARCH_CHOICE_PREFIX, clearFileSearchChoices } from './choices';

export const FILE_SEARCH_UPLOAD_PREFIX = 'file-search-upload:';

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

/** Drops every composer draft. These hold whatever the user typed, and a paste held as a file
 * keeps its entire text in the files draft, so they outlive a sign-out and the browser tab keeps
 * its identity across an in-app account switch: the ordinary draft restore could otherwise hand
 * the next account the previous one's writing. Called on the way out of a session rather than only
 * on the way in, because a social sign-in returns through the silent refresh and never passes the
 * login mutation at all. */
export function clearComposerDraftStorage() {
  clearFileSearchChoices();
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

export function clearAllConversationStorage() {
  const keys = Object.keys(localStorage);
  keys.forEach((key) => {
    if (
      key.startsWith(LocalStorageKeys.LAST_MCP_) ||
      key.startsWith(LocalStorageKeys.LAST_CODE_TOGGLE_) ||
      key.startsWith(LocalStorageKeys.LAST_MEMORY_TOGGLE_) ||
      key.startsWith(LocalStorageKeys.TEXT_DRAFT) ||
      key.startsWith(LocalStorageKeys.AGENT_ID_PREFIX) ||
      key.startsWith(LocalStorageKeys.LAST_CONVO_SETUP) ||
      key === LocalStorageKeys.LAST_SPEC ||
      key === LocalStorageKeys.LAST_MODEL ||
      key === LocalStorageKeys.LAST_TOOLS
    ) {
      localStorage.removeItem(key);
    }
  });
}

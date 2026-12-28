import type { BranchMemory, ViewedBranches } from '@librechat/chat/react';

/** Prefix of the branches a conversation was left on, per conversation id. */
export const VIEWED_BRANCHES_PREFIX = 'viewedBranches_';

/** Keeps the viewed branches in this browser: message ids only, never their text. */
export const branchMemory: BranchMemory = {
  read: (conversationId) => {
    try {
      const stored = localStorage.getItem(`${VIEWED_BRANCHES_PREFIX}${conversationId}`);
      return stored ? ((JSON.parse(stored) as ViewedBranches | null) ?? {}) : {};
    } catch {
      return {};
    }
  },
  write: (conversationId, branches) => {
    const key = `${VIEWED_BRANCHES_PREFIX}${conversationId}`;
    try {
      if (Object.keys(branches).length === 0) {
        localStorage.removeItem(key);
        return;
      }
      localStorage.setItem(key, JSON.stringify(branches));
    } catch {
      /** Blocked or full storage must not break the chat. */
    }
  },
};

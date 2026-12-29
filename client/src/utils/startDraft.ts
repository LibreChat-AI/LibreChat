import { request } from 'librechat-data-provider';
import type { TSubmission } from 'librechat-data-provider';
import { canWriteAccountStorage } from './storageOwner';
import { getStorageSession } from './localStorage';
import { getConversationDraftId } from './drafts';

// The submission already owns the text and attachments. Only track its right to return them.
// A newer start, deletion or a session change revokes it even if the request finishes later.
const starts = new Map<string, symbol>();

export function forgetDraftStart(id: string): void {
  starts.delete(id);
}

export function trackDraftStart(submission: TSubmission, index: number) {
  const id = getConversationDraftId(index, submission.conversation.conversationId);
  const generation = request.getAuthGeneration?.();
  const session = getStorageSession();
  const token = Symbol();
  starts.set(id, token);
  return {
    current: () =>
      starts.get(id) === token &&
      generation === request.getAuthGeneration?.() &&
      session === getStorageSession() &&
      canWriteAccountStorage(),
    release: () => {
      if (starts.get(id) === token) starts.delete(id);
    },
  };
}

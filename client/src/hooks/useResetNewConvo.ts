import { useCallback } from 'react';
import { Constants } from 'librechat-data-provider';
import { useQueryClient } from '@tanstack/react-query';
import { clearMessagesCache } from '~/utils/messages';
import store from '~/store';

/**
 * For a page that opens `/c/new` by its address. The chat route begins the conversation, but
 * leaves the parallel conversations and the transcript of an earlier new chat alone.
 */
export default function useResetNewConvo(): () => void {
  const queryClient = useQueryClient();
  const clearAllConversations = store.useClearConvoState();
  return useCallback(() => {
    /* `true` clears every parallel conversation a multi-conversation session left
       open, not just the active one. */
    clearAllConversations(true);
    clearMessagesCache(queryClient, Constants.NEW_CONVO);
  }, [clearAllConversations, queryClient]);
}

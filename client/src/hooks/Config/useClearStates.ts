import { useStore } from 'jotai';
import { useRecoilCallback } from 'recoil';
import { Constants } from 'librechat-data-provider';
import {
  filesFamily,
  presetFamily,
  clearHeldSends,
  clearQueueState,
  clearSteerState,
  abortScrollFamily,
  isSubmittingFamily,
  useClearSubmissions,
  getReasoningStateKey,
  optionSettingsFamily,
  showStopButtonByIndex,
  submissionStartFamily,
  showSkillsPopoverFamily,
  clearPendingComposerContext,
  clearPendingReasoningOverrides,
} from '@librechat/chat/react';
import { siblingIdxFamily, siblingKey } from '~/components/Chat/Messages/Thread/state';
import { clearAllComposerContextDrafts, getConversationDraftId } from '~/utils/drafts';
import { clearLocalStorage, clearComposerDraftStorage } from '~/utils/localStorage';
import { resetChatFilterSessionAtom } from '~/components/Conversations/chatFilters';
import { showFilesDialogAtom, filesDialogTriggerAtom } from '~/store/filesDialog';
import { resetFacetsAtom } from '~/components/Conversations/facets';
import { cancelAllUploads } from '~/hooks/Files/useFileHandling';
import { activeRunFamily } from '~/hooks/SSE/atoms';
import { resetDraftsAtom } from '~/store/drafts';
import { resetMCPStateAtom } from '~/store/mcp';
import store from '~/store';

export type ClearStatesOptions = {
  /** Skip clearing shared browser storage when another account already owns it. */
  preserveStorage?: boolean;
  /** Keep saved account-level model/tool/conversation choices while still clearing drafts. */
  preserveAccountSettings?: boolean;
};

export default function useClearStates() {
  const clearConversations = store.useClearConvoState();
  const clearSubmissions = useClearSubmissions();
  const jotaiStore = useStore();

  const clearStates = useRecoilCallback(
    ({ reset, snapshot }) =>
      async (skipFirst?: boolean, options?: ClearStatesOptions) => {
        const preserveStorage = options?.preserveStorage === true;
        const preserveAccountSettings = options?.preserveAccountSettings === true;

        /* Synchronous cleanup runs before any await so callers that immediately replace or reload
           the document still clear streams, queues, uploads, drafts, and storage first. */
        clearSubmissions(skipFirst);
        /* Jotai's default store outlives the authenticated route: left alone, a
           file manager open at logout reopens for the next session, still
           holding the previous session's unmounted opener. */
        jotaiStore.set(showFilesDialogAtom, false);
        jotaiStore.set(filesDialogTriggerAtom, null);

        if (skipFirst !== true) {
          clearQueueState(jotaiStore);
          clearSteerState(jotaiStore);
          cancelAllUploads();
          jotaiStore.set(resetChatFilterSessionAtom);
          jotaiStore.set(resetMCPStateAtom);
          jotaiStore.set(resetFacetsAtom);
          jotaiStore.set(resetDraftsAtom);
          clearPendingReasoningOverrides(jotaiStore);
          clearPendingComposerContext(jotaiStore);
          clearHeldSends(jotaiStore);
          clearAllComposerContextDrafts();
          if (!preserveStorage) {
            if (preserveAccountSettings) {
              clearComposerDraftStorage();
            } else {
              clearLocalStorage(false);
            }
          }
        }

        void clearConversations(skipFirst);

        const keys = snapshot.getLoadable(store.conversationKeysAtom).valueMaybe() ?? [];
        if (skipFirst === true) {
          const firstConvoId = snapshot
            .getLoadable(store.conversationByIndex(0))
            .valueMaybe()?.conversationId;
          const keptReasoningKeys = new Set<string>([
            getReasoningStateKey(null, 0),
            getReasoningStateKey(firstConvoId, 0),
          ]);
          const keptContextKeys = new Set<string>(['0', firstConvoId ?? Constants.NEW_CONVO]);
          clearPendingReasoningOverrides(jotaiStore, keptReasoningKeys);
          clearHeldSends(jotaiStore, keptReasoningKeys);
          /* Staged quotes and skill picks are keyed by every conversation the
             composer has visited, not only the panes mounted now: sweep them all
             so none reaches the next session's composer. */
          clearPendingComposerContext(jotaiStore, keptContextKeys);
          clearAllComposerContextDrafts(
            new Set([getConversationDraftId(0, firstConvoId), getConversationDraftId(0, null)]),
          );
        }

        for (const key of keys) {
          if (skipFirst === true && key === 0) {
            continue;
          }

          jotaiStore.set(filesFamily(key), new Map());
          jotaiStore.set(presetFamily(key), null);
          jotaiStore.set(showStopButtonByIndex(key), false);
          jotaiStore.set(abortScrollFamily(key), false);
          jotaiStore.set(submissionStartFamily(key), null);
          jotaiStore.set(isSubmittingFamily(key), false);
          jotaiStore.set(optionSettingsFamily(key), {});
          reset(store.showMentionPopoverFamily(key));
          reset(store.showPlusPopoverFamily(key));
          reset(store.showPromptsPopoverFamily(key));
          jotaiStore.set(showSkillsPopoverFamily(key), false);
          reset(store.activePromptByIndex(key));
          reset(store.globalAudioURLFamily(key));
          reset(store.globalAudioFetchingFamily(key));
          reset(store.globalAudioPlayingFamily(key));
          jotaiStore.set(activeRunFamily(key), null);
          reset(store.audioRunFamily(key));
          jotaiStore.set(siblingIdxFamily(siblingKey(key.toString())), 0);
        }

        if (skipFirst === true && !preserveStorage) {
          clearLocalStorage(true);
        }
      },
    [clearConversations, clearSubmissions, jotaiStore],
  );

  return clearStates;
}

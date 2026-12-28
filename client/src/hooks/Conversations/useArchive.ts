import { useCallback } from 'react';
import { useRecoilCallback } from 'recoil';
import { useNavigate } from 'react-router-dom';
import { getDefaultStore, useSetAtom } from 'jotai';
import { Constants } from 'librechat-data-provider';
import { useToastContext } from '@librechat/client';
import { filesFamily, isSubmittingFamily, sideChatAtom } from '@librechat/chat/react';
import type { TConversation } from 'librechat-data-provider';
import { getDraft, getFilesDraft, getNewConversationDraftId, isNotFoundError } from '~/utils';
import { runPlaygroundAction } from '~/components/Chat/Playground/state';
import { mainTextareaId, NotificationSeverity } from '~/common';
import { navigationGenerationAtom } from '~/store/navigation';
import { useArchiveConvoMutation } from '~/data-provider';
import useNavigateToConvo from './useNavigateToConvo';
import { useLiveAnnouncer } from '~/Providers';
import useNewConvo from '~/hooks/useNewConvo';
import useLocalize from '~/hooks/useLocalize';
import store from '~/store';

const { NEW_CONVO } = Constants;

/** Chats with a request on its way, page-wide: a second one could land after an Undo. */
const busy = new Set<string>();

const generation = () => getDefaultStore().get(navigationGenerationAtom);

/**
 * Whether going back to a chat would take something from the new chat on screen. Reads the draft
 * itself: the setting, a temporary chat and another tab's claim all decide what is kept there.
 */
const wouldLose = () => {
  const atoms = getDefaultStore();
  if (atoms.get(isSubmittingFamily(0)) || atoms.get(sideChatAtom) != null) {
    return true;
  }
  const id = getNewConversationDraftId();
  const composer = document.getElementById(mainTextareaId) as HTMLTextAreaElement | null;
  if (composer?.value.trim() && getDraft(id) !== composer.value) {
    return true;
  }
  const { fileIds, pendingPastes } = getFilesDraft(id);
  return Array.from(atoms.get(filesFamily(0))).some(
    ([key, file]) => pendingPastes[key] == null && !(fileIds.includes(key) && file.progress >= 1),
  );
};

/** Archives and restores one chat, the same from the sidebar, the header menu and the keyboard. */
export default function useArchive(onDone?: () => void): {
  /** Offers Undo once done, and opens a new chat when the archived one was on screen. */
  archive: (conversationId: string) => void;
  restore: (conversationId: string) => void;
  isLoading: boolean;
} {
  const localize = useLocalize();
  const navigate = useNavigate();
  const { showToast } = useToastContext();
  const run = useSetAtom(runPlaygroundAction);
  const { newConversation } = useNewConvo();
  const { announcePolite } = useLiveAnnouncer();
  const { navigateToConvo } = useNavigateToConvo();
  const { setConversation } = store.useSetConversationAtom(0);
  const { mutateAsync, isLoading } = useArchiveConvoMutation();

  /**
   * The chat on screen when a request lands. The row that sent it may be gone by then, so the
   * address and the store are read instead of a render. A new chat's first turn can carry its own
   * id while the address still says `new`.
   */
  const getOpenId = useRecoilCallback(
    ({ snapshot }) =>
      () => {
        const id = /\/c\/([^/]+)\/?$/.exec(window.location.pathname)?.[1];
        if (id !== NEW_CONVO) {
          return id;
        }
        return snapshot.getLoadable(store.conversationIdByIndex(0)).valueMaybe() ?? NEW_CONVO;
      },
    [],
  );

  /** Continues on the promise: callbacks given to `mutate` are dropped with the row. */
  const request = useCallback(
    (
      conversationId: string,
      isArchived: boolean,
      onSuccess: (conversation: TConversation) => void,
      onError: (error: unknown) => void,
    ) => {
      if (busy.has(conversationId)) {
        return;
      }
      busy.add(conversationId);
      void mutateAsync({ conversationId, isArchived })
        .finally(() => busy.delete(conversationId))
        .then((conversation) => {
          setConversation((prev) =>
            prev?.conversationId === conversationId ? { ...prev, isArchived } : prev,
          );
          onSuccess(conversation);
        }, onError);
    },
    [mutateAsync, setConversation],
  );

  const fail = useCallback(
    (key: Parameters<typeof localize>[0]) =>
      showToast({ message: localize(key), severity: NotificationSeverity.ERROR }),
    [localize, showToast],
  );

  const failRestore = useCallback(
    (error: unknown) =>
      fail(isNotFoundError(error) ? 'com_ui_conversation_not_found' : 'com_ui_unarchive_error'),
    [fail],
  );

  /** `left` is the navigation that replaced the archived chat, if it was on screen. The chat is
   *  only opened again while that is still the reader's latest one. */
  const undo = useCallback(
    (conversationId: string, left?: number) =>
      request(
        conversationId,
        false,
        (conversation) => {
          const message = localize('com_ui_convo_unarchived');
          if (left === generation() && getOpenId() === NEW_CONVO && !wouldLose()) {
            navigateToConvo(conversation);
            announcePolite({ message, isStatus: true });
            return;
          }
          showToast({ message });
        },
        failRestore,
      ),
    [request, failRestore, getOpenId, navigateToConvo, announcePolite, showToast, localize],
  );

  const archive = useCallback(
    (conversationId: string) => {
      const settle = () => {
        let left: number | undefined;
        if (getOpenId() === conversationId) {
          newConversation();
          left = generation();
          navigate(`/c/${NEW_CONVO}`, { replace: true });
        }
        onDone?.();
        showToast({
          message: localize('com_ui_convo_archived'),
          action: { label: localize('com_ui_undo'), onClick: () => undo(conversationId, left) },
        });
      };
      run(
        () => request(conversationId, true, settle, () => fail('com_ui_archive_error')),
        conversationId,
      );
    },
    [run, request, getOpenId, newConversation, navigate, onDone, showToast, localize, undo, fail],
  );

  const restore = useCallback(
    (conversationId: string) =>
      request(
        conversationId,
        false,
        () => {
          /* The row leaves the archive with this menu, so the message needs a region that stays. */
          announcePolite({ message: localize('com_ui_convo_unarchived'), isStatus: true });
          onDone?.();
        },
        failRestore,
      ),
    [request, announcePolite, localize, onDone, failRestore],
  );

  return { archive, restore, isLoading };
}

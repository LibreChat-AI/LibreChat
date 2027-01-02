import { memo, useRef, useCallback, useLayoutEffect } from 'react';
import { useStore, useSetAtom } from 'jotai';
import { useNavigate } from 'react-router-dom';
import { useToastContext } from '@librechat/client';
import { useQueryClient } from '@tanstack/react-query';
import { sideChatAtom, requestSideChat } from '@librechat/chat/react';
import { QueryKeys, isRetiredEndpoint } from 'librechat-data-provider';
import type { TConversation } from 'librechat-data-provider';
import type { MouseEvent, MutableRefObject } from 'react';
import type { MenuItemProps } from '~/common';
import {
  useDeleteConversationMutation,
  usePinConversationMutation,
  useMarkConversationUnreadMutation,
} from '~/data-provider';
import { applyDraftApproval, fetchConversationRecord } from '~/utils/draftApproval';
import useOpenConversationId from '~/hooks/Conversations/useOpenConversationId';
import { runPlaygroundAction } from '~/components/Chat/Playground/state';
import { useLocalize, useNewConvo, useProjectsAccess } from '~/hooks';
import useCopyToClipboard from '~/hooks/Messages/useCopyToClipboard';
import useProjectMenuItem from '~/hooks/Chat/useProjectMenuItem';
import useArchive from '~/hooks/Conversations/useArchive';
import { NotificationSeverity } from '~/common';
import { chatUrl } from '../link';

export type ConvoMenuHandlers = {
  openTab: () => void;
  openBeside: () => void;
  copyLink: () => void;
  pin: () => void;
  markUnread: () => void;
  archive: (e?: MouseEvent) => void;
  instantDelete: (e: MouseEvent) => void;
};

export type ConvoMenuLoading = {
  pin: boolean;
  archive: boolean;
  delete: boolean;
};

/**
 * The part of a row's overflow menu that costs something: five mutations, the projects, the route,
 * the chat context and the new-conversation machinery. The menu's trigger stays mounted on every
 * row the pointer reaches, so it cannot carry these; they mount here only once the menu is
 * used and publish their handlers through `handlersRef` for the trigger's items to call, and the
 * project row, which is a list of its own, through `onProjectItem`.
 *
 * Memoized because that row is new on every render: handing it over renders the menu again, and
 * that must not render this again.
 */
function ConvoMenuController({
  conversationId,
  chatProjectId,
  isPinned,
  isArchived,
  isMenuOpen,
  retainView,
  toggleNav,
  setIsPopoverActive,
  handlersRef,
  onLoadingChange,
  onProjectItem,
}: {
  conversationId: string | null;
  chatProjectId: string | null;
  isPinned: boolean;
  isArchived: boolean;
  isMenuOpen: boolean;
  retainView: () => void;
  /** Leaves the sidebar the way selecting a conversation does; see `ConvoOptions`. */
  toggleNav?: (afterSlide?: () => void) => void;
  setIsPopoverActive: (open: boolean) => void;
  handlersRef: MutableRefObject<ConvoMenuHandlers | null>;
  onLoadingChange: (loading: ConvoMenuLoading) => void;
  /** The row that files the chat in a project, or `null` for a person without projects. */
  onProjectItem: (item: MenuItemProps | null) => void;
}) {
  const localize = useLocalize();
  const run = useSetAtom(runPlaygroundAction);
  const queryClient = useQueryClient();
  const { showToast } = useToastContext();

  const navigate = useNavigate();
  /* A mutation callback outlives the click that made it: the chat it should compare
     against is whichever one is open when the request resolves, not the one that was
     open when the menu item was pressed. */
  const getOpenConversationId = useOpenConversationId();
  const { newConversation } = useNewConvo();

  const settleRow = useCallback(() => {
    retainView();
    setIsPopoverActive(false);
  }, [retainView, setIsPopoverActive]);
  const {
    archive: archiveConvo,
    restore: restoreConvo,
    isLoading: archiveLoading,
  } = useArchive(settleRow);
  const pinConvoMutation = usePinConversationMutation();
  const markUnreadMutation = useMarkConversationUnreadMutation();

  const deleteMutation = useDeleteConversationMutation({
    onSuccess: () => {
      if (getOpenConversationId() === conversationId) {
        newConversation();
        navigate('/c/new', { replace: true });
      }
      retainView();
      showToast({
        message: localize('com_ui_convo_delete_success'),
        severity: NotificationSeverity.SUCCESS,
        showIcon: true,
      });
    },
    onError: () => {
      showToast({
        message: localize('com_ui_convo_delete_error'),
        severity: NotificationSeverity.ERROR,
        showIcon: true,
      });
    },
  });

  const instantDelete = useCallback(
    (e: MouseEvent) => {
      e.stopPropagation();
      const convoId = conversationId ?? '';
      if (!convoId) {
        return;
      }
      run(() => deleteMutation.mutate({ conversationId: convoId, source: 'button' }), convoId);
    },
    [conversationId, deleteMutation, run],
  );

  const archive = useCallback(
    (e?: MouseEvent) => {
      e?.stopPropagation();
      if (!conversationId) {
        return;
      }
      if (isArchived) {
        restoreConvo(conversationId);
      } else {
        archiveConvo(conversationId);
      }
    },
    [conversationId, isArchived, archiveConvo, restoreConvo],
  );

  const pin = useCallback(() => {
    const convoId = conversationId ?? '';
    if (!convoId) {
      return;
    }
    pinConvoMutation.mutate(
      { conversationId: convoId, pinned: !isPinned },
      {
        onSuccess: () => setIsPopoverActive(false),
        onError: () => {
          showToast({
            message: localize(isPinned ? 'com_ui_unpin_error' : 'com_ui_pin_error'),
            severity: NotificationSeverity.ERROR,
            showIcon: true,
          });
        },
      },
    );
  }, [conversationId, isPinned, pinConvoMutation, setIsPopoverActive, showToast, localize]);

  const markUnread = useCallback(() => {
    const convoId = conversationId ?? '';
    if (!convoId) {
      return;
    }
    markUnreadMutation.mutate(
      { conversationId: convoId },
      {
        onSuccess: () => setIsPopoverActive(false),
        onError: () => {
          showToast({
            message: localize('com_ui_mark_unread_error'),
            severity: NotificationSeverity.ERROR,
            showIcon: true,
          });
        },
      },
    );
  }, [conversationId, markUnreadMutation, setIsPopoverActive, showToast, localize]);

  const openTab = useCallback(() => {
    if (conversationId) {
      window.open(chatUrl(conversationId), '_blank', 'noopener');
    }
  }, [conversationId]);

  const copy = useCopyToClipboard({ text: conversationId ? chatUrl(conversationId) : '' });
  const copyLink = useCallback(() => {
    if (copy(() => undefined)) {
      showToast({
        message: localize('com_ui_link_copied_private'),
        severity: NotificationSeverity.SUCCESS,
        showIcon: true,
      });
    }
  }, [copy, localize, showToast]);

  const { canUse: canUseProjects } = useProjectsAccess();
  const canAssign = canUseProjects && conversationId != null && conversationId !== '';
  const projectItem = useProjectMenuItem({
    conversationId: conversationId ?? '',
    chatProjectId,
    enabled: isMenuOpen && canAssign,
    onAssigned: () => setIsPopoverActive(false),
  });
  useLayoutEffect(() => {
    onProjectItem(canAssign ? projectItem : null);
  }, [canAssign, onProjectItem, projectItem]);

  /**
   * Opens the conversation beside the chat on screen. A side chat builds its turns from the
   * conversation's full record, which a sidebar row does not hold, so the record is read first.
   */
  const store = useStore();
  const setSideChat = useSetAtom(sideChatAtom);
  /** Called when the record lands, which can be after this row was drawn again. */
  const leaveSidebar = useRef(toggleNav);
  leaveSidebar.current = toggleNav;
  const openBeside = useCallback(() => {
    const convoId = conversationId ?? '';
    if (!convoId) {
      return;
    }
    const request = requestSideChat(store);
    if (request == null) {
      return;
    }
    const { beside, settle } = request;
    setIsPopoverActive(false);
    const refuse = (message: string) =>
      showToast({ message, severity: NotificationSeverity.ERROR, showIcon: true });
    /**
     * Whether this is still what the reader wants, asked at every step that waits: after the
     * record is read, and again after the sidebar has got out of the way. A conversation is not
     * opened beside itself.
     */
    const wanted = (): boolean => request.wanted() && beside.conversationId !== convoId;
    const key = [QueryKeys.conversation, convoId];
    queryClient
      .fetchQuery(key, (request) => fetchConversationRecord(queryClient, convoId, request))
      .then(
        (conversation) => {
          if (!wanted()) {
            settle();
            return;
          }
          if (
            conversation == null ||
            isRetiredEndpoint(conversation.endpoint) ||
            isRetiredEndpoint(conversation.endpointType)
          ) {
            settle();
            refuse(localize('com_ui_side_chat_unsupported'));
            return;
          }
          const open = () => {
            const stillWanted = wanted();
            settle();
            if (!stillWanted) return;
            // A newer detail may have landed while the drawer was closing.
            const record = queryClient.getQueryData<TConversation | null>(key);
            if (
              record?.conversationId === convoId &&
              !isRetiredEndpoint(record.endpoint) &&
              !isRetiredEndpoint(record.endpointType)
            ) {
              setSideChat({ conversation: applyDraftApproval(queryClient, record) });
            }
          };
          /**
           * On a small screen the sidebar is a drawer over the chat, so it gets out of the way
           * first, the way it does when a conversation is selected; on a wide one this opens
           * at once. The drawer takes a few frames to leave, so the request stays the reader's
           * newest until then and is asked about once more.
           */
          if (leaveSidebar.current == null) {
            open();
            return;
          }
          leaveSidebar.current(open);
        },
        () => {
          if (settle()) {
            refuse(localize('com_ui_side_chat_load_error'));
          }
        },
      );
  }, [conversationId, queryClient, setIsPopoverActive, setSideChat, showToast, localize, store]);

  handlersRef.current = { openTab, openBeside, copyLink, pin, markUnread, archive, instantDelete };

  const pinLoading = pinConvoMutation.isLoading;
  const deleteLoading = deleteMutation.isLoading;
  useLayoutEffect(() => {
    onLoadingChange({ pin: pinLoading, archive: archiveLoading, delete: deleteLoading });
  }, [onLoadingChange, pinLoading, archiveLoading, deleteLoading]);

  return null;
}

export default memo(ConvoMenuController);

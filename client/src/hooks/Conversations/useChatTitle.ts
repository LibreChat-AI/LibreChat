import { useEffect } from 'react';
import { Constants } from 'librechat-data-provider';
import { useQueryClient } from '@tanstack/react-query';
import type { TConversation } from 'librechat-data-provider';
import { getPageTitle, hasRealTitle, setDocumentTitle } from '~/utils/documentTitle';
import { findConvoInAllQueries } from '~/utils/convos';
import { useLocalize } from '~/hooks';

/**
 * Names the tab after the open chat, and "New chat" with the app's name until it has a title.
 * Covers what no click announces: a direct visit, a reload, and Back or Forward.
 */
export default function useChatTitle({
  conversationId,
  conversation,
  appTitle,
}: {
  /** The chat in the address. */
  conversationId: string;
  /** The pane's chat, which can still be the previous one for a render after a navigation. */
  conversation?: TConversation | null;
  /** Undefined until the startup config answers. */
  appTitle?: string;
}) {
  const localize = useLocalize();
  const queryClient = useQueryClient();
  const newChat = localize('com_ui_new_chat');
  const id = conversation?.conversationId;
  const title = conversation?.title;
  const titleSetByUser = conversation?.titleSetByUser === true;

  useEffect(() => {
    if (appTitle == null) {
      return;
    }
    const unsaved = !conversationId || conversationId === Constants.NEW_CONVO;
    if (!unsaved && id !== conversationId) {
      return;
    }
    /** A generated title reaches the cached lists before the pane's own copy. */
    const cached =
      id && id !== Constants.NEW_CONVO ? findConvoInAllQueries(queryClient, id) : undefined;
    const named = [cached?.title, title].find(hasRealTitle);
    setDocumentTitle(named ?? (titleSetByUser && title ? title : getPageTitle(newChat)));
  }, [appTitle, conversationId, id, title, titleSetByUser, newChat, queryClient]);
}

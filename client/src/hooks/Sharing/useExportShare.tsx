import { useState, useRef } from 'react';
import { useRecoilValue } from 'recoil';
import { Upload, Share2 } from 'lucide-react';
import { PermissionTypes, Permissions } from 'librechat-data-provider';
import { useGetSharedLinkQuery } from 'librechat-data-provider/react-query';
import type { ReactNode } from 'react';
import type * as t from '~/common';
import ExportModal from '~/components/Nav/ExportConversation/ExportModal';
import { useHasAccess, useLocalize, useProjectsAccess } from '~/hooks';
import { ShareButton } from '~/components/Conversations/ConvoOptions';
import { isTemporaryConversation } from '~/utils/conversation';
import { useProjectChatStatusQuery } from '~/data-provider';
import store from '~/store';

export type UseExportShareResult = {
  /** New and search conversations have nothing to export or share. */
  show: boolean;
  items: t.MenuItemProps[];
  hasSharedLink: boolean;
  /** Rendered by whichever surface owns the menu; both need the same instance. */
  dialogs: ReactNode;
};

/**
 * Export and share as menu items, so the desktop icon menu and the mobile
 * overflow menu share one set of items and one pair of dialogs.
 */
export default function useExportShare({
  isSharedButtonEnabled,
  isMenuOpen = false,
}: {
  isSharedButtonEnabled: boolean;
  isMenuOpen?: boolean;
}): UseExportShareResult {
  const localize = useLocalize();
  const [showExports, setShowExports] = useState(false);
  const [showShareDialog, setShowShareDialog] = useState(false);

  const shareButtonRef = useRef<HTMLButtonElement>(null);
  const exportButtonRef = useRef<HTMLButtonElement>(null);

  const canCreateSharedLinks = useHasAccess({
    permissionType: PermissionTypes.SHARED_LINKS,
    permission: Permissions.CREATE,
  });
  const conversation = useRecoilValue(store.conversationByIndex(0));

  const exportable =
    conversation != null &&
    conversation.conversationId != null &&
    conversation.conversationId !== 'new' &&
    conversation.conversationId !== 'search';

  /** Declared before the `exportable` gate so hook order stays stable. */
  const { data: share } = useGetSharedLinkQuery(conversation?.conversationId ?? '', {
    enabled: exportable && isSharedButtonEnabled,
  });

  const canLink = isSharedButtonEnabled && canCreateSharedLinks;
  const { canShareChats } = useProjectsAccess();
  /** Somebody who may neither make links nor share with a project can still end what they shared. */
  const { data: status } = useProjectChatStatusQuery(conversation?.conversationId ?? '', {
    enabled: exportable && isMenuOpen && !canLink && !canShareChats,
  });

  const items: t.MenuItemProps[] = [
    {
      label: localize('com_ui_share'),
      onClick: () => setShowShareDialog(true),
      icon: <Share2 className="text-text-secondary size-4" />,
      show:
        canLink ||
        (canShareChats && !isTemporaryConversation(conversation)) ||
        status?.shared != null,
      /** NOTE: THE FOLLOWING PROPS ARE REQUIRED FOR MENU ITEMS THAT OPEN DIALOGS */
      hideOnClick: false,
      ref: shareButtonRef,
      render: (props) => <button {...props} data-testid="share-conversation-menu-item" />,
    },
    {
      label: localize('com_endpoint_export'),
      onClick: () => setShowExports(true),
      icon: <Upload className="text-text-secondary size-4" />,
      /** NOTE: THE FOLLOWING PROPS ARE REQUIRED FOR MENU ITEMS THAT OPEN DIALOGS */
      hideOnClick: false,
      ref: exportButtonRef,
      render: (props) => <button {...props} />,
    },
  ];

  return {
    show: exportable,
    items,
    hasSharedLink: Boolean(share?.shareId),
    dialogs: exportable ? (
      <>
        <ExportModal
          open={showExports}
          onOpenChange={setShowExports}
          conversation={conversation}
          triggerRef={exportButtonRef}
          aria-label={localize('com_ui_export_convo_modal')}
        />
        <ShareButton
          triggerRef={shareButtonRef}
          links={canLink}
          conversationId={conversation.conversationId ?? ''}
          open={showShareDialog}
          onOpenChange={setShowShareDialog}
        />
      </>
    ) : null,
  };
}

import { useState, useId } from 'react';
import * as Ariakit from '@ariakit/react';
import { PermissionTypes, Permissions } from 'librechat-data-provider';
import { BookmarkFilledIcon, BookmarkIcon } from '@radix-ui/react-icons';
import { DropdownPopup, TooltipAnchor, Button, SectionIcons } from '@librechat/client';
import { Ellipsis, BookCopy, PlusCircle, HatGlasses, Check, ChartNoAxesGantt } from 'lucide-react';
import type { TStartupConfig } from 'librechat-data-provider';
import type { TraceControl } from '~/components/Chat/Trace';
import type * as t from '~/common';
import useTemporaryChat from '~/hooks/Conversations/useTemporaryChat';
import { usePullRequestMenu } from '~/components/Chat/PullRequest';
import useBookmarkItems from '~/hooks/Sharing/useBookmarkItems';
import useMultiConvo from '~/hooks/Conversations/useMultiConvo';
import { BookmarkContext } from '~/Providers/BookmarkContext';
import useChatOptions from '~/hooks/Sharing/useChatOptions';
import { useHasAccess, useLocalize } from '~/hooks';
import { NewChatLink } from './NewChat';
import { cn } from '~/utils';

/**
 * Mobile overflow menu. Collapses the header's secondary actions behind a
 * single control so the bar holds four targets instead of seven. Each action's
 * behaviour and visibility rule comes from the hook that also drives its
 * desktop button, so the two surfaces cannot drift apart.
 */
export default function HeaderMenu({
  anchor,
  newChat,
  openPresets,
  presetsOpen,
  startupConfig,
  trace,
  className,
  readOnly = false,
  pullRequestConversationId,
  handoffItem,
}: {
  anchor?: React.RefObject<HTMLDivElement>;
  newChat?: boolean;
  openPresets?: () => void;
  presetsOpen?: boolean;
  startupConfig?: TStartupConfig;
  /** A read-only subagent thread offers share and export but no edits to the chat. */
  readOnly?: boolean;
  /** Owned by the header, which also renders the desktop trace button from it. */
  trace?: TraceControl;
  /** The saved conversation whose pull request this menu offers; none for a new chat or a child thread. */
  pullRequestConversationId?: string;
  className?: string;
  handoffItem?: t.MenuItemProps;
}) {
  const localize = useLocalize();
  const menuId = useId();
  const [isOpen, setIsOpen] = useState(false);

  const hasAccessToBookmarks = useHasAccess({
    permissionType: PermissionTypes.BOOKMARKS,
    permission: Permissions.USE,
  });
  const hasAccessToMultiConvo = useHasAccess({
    permissionType: PermissionTypes.MULTI_CONVO,
    permission: Permissions.USE,
  });
  const hasAccessToTemporaryChat = useHasAccess({
    permissionType: PermissionTypes.TEMPORARY_CHAT,
    permission: Permissions.USE,
  });

  const pullRequest = usePullRequestMenu(pullRequestConversationId ?? '');
  const multiConvo = useMultiConvo();
  const temporary = useTemporaryChat();
  const bookmarks = useBookmarkItems({ enabled: hasAccessToBookmarks === true });
  const exportShare = useChatOptions({
    isSharedButtonEnabled: startupConfig?.sharedLinksEnabled ?? false,
    readOnly,
    isMenuOpen: isOpen,
    closeMenu: () => setIsOpen(false),
  });

  const showBookmarks = hasAccessToBookmarks === true && bookmarks.show;
  const showCompare = hasAccessToMultiConvo === true && multiConvo.show;
  const showTemporary =
    (hasAccessToTemporaryChat === true || temporary.isEnforced) && temporary.show;

  const items: t.MenuItemProps[] = [];

  /** `separate` marks an entry as *being* a divider, so it needs its own slot. */
  const pushGroup = (...group: t.MenuItemProps[]) => {
    if (items.length > 0) {
      items.push({ separate: true });
    }
    items.push(...group);
  };

  if (newChat) {
    items.push({
      id: 'header-new-chat',
      label: localize('com_ui_new_chat'),
      icon: <SectionIcons.newChat className="text-text-secondary size-4" />,
      render: <NewChatLink />,
    });
  }
  if (openPresets) {
    items.push({
      id: 'header-presets',
      label: localize('com_endpoint_examples'),
      icon: <BookCopy className="text-text-secondary size-4" />,
      onClick: openPresets,
    });
  }

  if (showBookmarks) {
    items.push({
      id: 'header-bookmarks',
      label: localize('com_ui_bookmarks'),
      icon: bookmarks.hasBookmarks ? (
        <BookmarkFilledIcon className="text-text-secondary size-4" />
      ) : (
        <BookmarkIcon className="text-text-secondary size-4" />
      ),
      subItems: bookmarks.items,
    });
  }

  if (showCompare) {
    items.push({
      id: 'header-compare',
      label: localize('com_ui_add_multi_conversation'),
      icon: <PlusCircle className="text-text-secondary size-4" />,
      onClick: multiConvo.addConversation,
    });
  }

  if (trace?.show === true) {
    pushGroup({
      id: 'header-trace',
      label: localize('com_ui_trace_view'),
      icon: <ChartNoAxesGantt className="text-text-secondary size-4" />,
      onClick: trace.open,
    });
  }

  if (pullRequest.item != null) {
    pushGroup(pullRequest.item);
  }

  if (handoffItem) pushGroup(handoffItem);

  if (exportShare.show) {
    pushGroup(...exportShare.items);
  }

  if (showTemporary) {
    pushGroup({
      id: 'header-temporary',
      label: temporary.isEnforced
        ? localize('com_ui_temporary_enforced')
        : localize('com_ui_temporary'),
      ariaChecked: temporary.isTemporary,
      disabled: temporary.isEnforced,
      className: cn(
        temporary.isTemporary && 'bg-surface-active',
        temporary.isEnforced && 'aria-disabled:opacity-100',
      ),
      icon: temporary.isTemporary ? (
        <Check className="text-text-primary size-4" />
      ) : (
        <HatGlasses className="text-text-secondary size-4" />
      ),
      onClick: temporary.toggle,
    });
  }

  if (items.length === 0) {
    return null;
  }

  /** Mirrors the desktop share button, which surfaces an active link in its tooltip. */
  const triggerDescription = exportShare.hasSharedLink
    ? localize('com_ui_chat_options_link_active')
    : localize('com_ui_more_options');

  return (
    <BookmarkContext.Provider value={{ bookmarks: bookmarks.bookmarks }}>
      <DropdownPopup
        data-icon-motion="off"
        portal={true}
        menuId={menuId}
        focusLoop={true}
        unmountOnHide={true}
        isOpen={isOpen}
        setIsOpen={setIsOpen}
        items={items}
        trigger={
          <TooltipAnchor
            ref={anchor}
            description={triggerDescription}
            render={
              <Ariakit.MenuButton
                id="header-menu-button"
                data-testid="header-overflow-menu"
                aria-label={triggerDescription}
                aria-expanded={isOpen || presetsOpen}
                render={
                  <Button
                    size="icon"
                    variant="header-action"
                    data-state={presetsOpen ? 'open' : undefined}
                    className={cn(
                      'relative size-9 shrink-0',

                      className,
                    )}
                  />
                }
              >
                <Ellipsis className="size-4" aria-hidden="true" />
                {exportShare.hasSharedLink && (
                  <span
                    className="bg-status-info ring-presentation absolute -inset-e-0.5 -top-0.5 size-2 rounded-full ring-2"
                    data-testid="header-menu-shared-link-indicator"
                    aria-hidden="true"
                  />
                )}
              </Ariakit.MenuButton>
            }
          />
        }
      />
      {showBookmarks && bookmarks.dialog}
      {exportShare.dialogs}
      {pullRequest.dialog}
    </BookmarkContext.Provider>
  );
}

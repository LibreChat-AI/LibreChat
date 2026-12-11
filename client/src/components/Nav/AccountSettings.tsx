import { useState, memo, useRef } from 'react';
import { useSetAtom } from 'jotai';
import { useSetRecoilState } from 'recoil';
import * as Menu from '@ariakit/react/menu';
import { useNavigate } from 'react-router-dom';
import { GearIcon, Avatar, Skeleton, TooltipAnchor, useMenuEscape } from '@librechat/client';
import { useProtectedImage } from '@librechat/chat/react';
import type { TUser } from 'librechat-data-provider';
import {
  Archive,
  ChevronRight,
  CircleHelp,
  Files,
  Keyboard,
  LifeBuoy,
  LogOut,
  Scale,
  ShieldCheck,
  Plug,
} from 'lucide-react';
import { ArchivedChatsModal } from '~/components/Nav/SettingsTabs/General/ArchivedChatsModal';
import { filesDialogTriggerAtom, showFilesDialogAtom } from '~/store/filesDialog';
import useDirection, { inlineSide } from '~/hooks/Nav/useDirection';
import SidebarIcon from '~/components/UnifiedSidebar/icons/Icon';
import { useEventSetupAccess } from '~/data-provider/Events';
import { ACTIVITY_PATH } from '~/components/Workspace/paths';
import { useGetStartupConfig } from '~/data-provider';
import { useAuthContext } from '~/hooks/AuthContext';
import { openInNewTab, policyUrls } from '~/utils';
import { settingsOpenAtom } from './Settings';
import { useLocalize } from '~/hooks';
import store from '~/store';

function AccountAvatar({ user }: { user?: TUser }) {
  const image = useProtectedImage(user?.avatar);
  return <Avatar user={user ? { ...user, avatar: image.url ?? '' } : undefined} size={28} />;
}

function HelpSubmenu({
  helpAndFaqURL,
  termsOfServiceURL,
  privacyPolicyURL,
  onShowShortcuts,
}: {
  helpAndFaqURL?: string;
  termsOfServiceURL?: string;
  privacyPolicyURL?: string;
  onShowShortcuts: () => void;
}) {
  const localize = useLocalize();
  const hasHelpFaq = !!helpAndFaqURL && helpAndFaqURL !== '/';
  const hasTos = !!termsOfServiceURL;
  const hasPrivacy = !!privacyPolicyURL;
  const showLegalDivider = (hasHelpFaq || true) && (hasTos || hasPrivacy);
  const submenuSide = inlineSide(useDirection(), 'end');
  const submenu = Menu.useMenuStore({ placement: `${submenuSide}-start` });
  const handleEscape = useMenuEscape(submenu);

  return (
    <Menu.MenuProvider store={submenu}>
      <Menu.MenuItem
        hideOnClick={false}
        render={
          <Menu.MenuButton className="select-item flex w-full cursor-pointer items-center gap-2 text-sm" />
        }
      >
        <SidebarIcon icon={CircleHelp} className="icon-md" />
        <span className="flex-1 text-start">{localize('com_nav_help')}</span>
        <ChevronRight className="text-text-secondary h-4 w-4 rtl:-scale-x-100" aria-hidden="true" />
      </Menu.MenuItem>
      <Menu.Menu
        data-icon-motion-scope="account-menu"
        portal
        gutter={12}
        hideOnEscape={handleEscape}
        className="popover-ui popover-from-left z-[126] w-[min(15.25rem,90vw)]"
      >
        {hasHelpFaq && (
          <Menu.MenuItem
            onClick={() => openInNewTab(helpAndFaqURL)}
            className="select-item text-sm"
          >
            <LifeBuoy className="icon-md" aria-hidden="true" />
            {localize('com_nav_help_faq')}
          </Menu.MenuItem>
        )}
        <Menu.MenuItem onClick={onShowShortcuts} className="select-item text-sm">
          <SidebarIcon icon={Keyboard} className="icon-md" />
          {localize('com_shortcut_keyboard_shortcuts')}
        </Menu.MenuItem>
        {showLegalDivider && (hasTos || hasPrivacy) && (
          <Menu.MenuSeparator className="bg-surface-hover -mx-1 my-1 h-px border-0" />
        )}
        {hasTos && (
          <Menu.MenuItem
            onClick={() => openInNewTab(termsOfServiceURL)}
            className="select-item text-sm"
          >
            <Scale className="icon-md" aria-hidden="true" />
            {localize('com_ui_terms_of_service')}
          </Menu.MenuItem>
        )}
        {hasPrivacy && (
          <Menu.MenuItem
            onClick={() => openInNewTab(privacyPolicyURL)}
            className="select-item text-sm"
          >
            <SidebarIcon icon={ShieldCheck} className="icon-md" />
            {localize('com_ui_privacy_policy')}
          </Menu.MenuItem>
        )}
      </Menu.Menu>
    </Menu.MenuProvider>
  );
}

function AccountSettings({ collapsed = false }: { collapsed?: boolean }) {
  const localize = useLocalize();
  const { user, logout } = useAuthContext();
  const { data: startupConfig } = useGetStartupConfig();
  const { privacyPolicyUrl, termsOfServiceUrl } = policyUrls(startupConfig);
  const setShowSettings = useSetAtom(settingsOpenAtom);
  const setShowFiles = useSetAtom(showFilesDialogAtom);
  const setFilesDialogTrigger = useSetAtom(filesDialogTriggerAtom);
  const setShowShortcutsDialog = useSetRecoilState(store.showShortcutsDialog);
  const [showArchived, setShowArchived] = useState(false);
  /** Asked once the menu has opened, and only where the deployment has events on. */
  const [opened, setOpened] = useState(false);
  const navigate = useNavigate();
  const eventsEnabled =
    startupConfig?.agentEventsEnabled === true &&
    startupConfig.automationsUnavailable !== 'clustered';
  const events = useEventSetupAccess(opened && eventsEnabled);
  const setsUpEvents =
    eventsEnabled &&
    (events.data?.read === true || events.data?.manage === true || events.data?.use === true);
  const accountSettingsButtonRef = useRef<HTMLButtonElement>(null);
  /** The collapsed rail opens the menu beside it, toward the content. */
  const railSide = inlineSide(useDirection(), 'end');
  const loadingEvents = events.isInitialLoading;
  const trimmedEmail = user?.email?.trim();
  const accountName = user?.name?.trim() || user?.username?.trim() || localize('com_nav_user');
  const accountEmail = trimmedEmail || localize('com_nav_user');
  const menu = Menu.useMenuStore({
    placement: collapsed ? `${railSide}-end` : 'top-start',
    setOpen: (open) => open && setOpened(true),
  });
  const handleEscape = useMenuEscape(menu);

  return (
    <Menu.MenuProvider store={menu}>
      <TooltipAnchor
        description={localize('com_nav_account_settings')}
        side="right"
        /* Expanded, the button draws the account name itself. */
        enabled={collapsed}
        render={
          <Menu.MenuButton
            ref={accountSettingsButtonRef}
            aria-label={localize('com_nav_account_settings')}
            data-testid="nav-user"
            className="hover:bg-surface-nav-hover aria-[expanded=true]:bg-surface-nav-selected duration-theme-fast relative flex h-9 w-9 items-center rounded-lg ps-1 transition-colors ease-out motion-reduce:transition-none"
          >
            <div className="size-7 shrink-0">
              <div className="relative flex">
                <AccountAvatar user={user} />
              </div>
            </div>
            {/* Always mounted: the rail fades and slides the name with its other labels. */}
            <span
              data-sidebar-navigation-label=""
              data-sidebar-label-fill=""
              aria-hidden={collapsed}
              dir="auto"
              className="text-text-primary text-sm ltr:text-left rtl:text-right"
            >
              <span className="block truncate">{accountName}</span>
            </span>
          </Menu.MenuButton>
        }
      />
      <Menu.Menu
        data-icon-motion-scope="account-menu"
        portal
        hideOnEscape={handleEscape}
        className="popover-ui z-[125] w-[min(19.0625rem,90vw)] md:w-[min(15.25rem,90vw)]"
        style={{
          transformOrigin: collapsed
            ? `${railSide === 'right' ? 'left' : 'right'} bottom`
            : 'bottom',
          translate: collapsed ? `${railSide === 'right' ? 4 : -4}px 0` : '0 -4px',
        }}
      >
        <TooltipAnchor
          description={accountEmail}
          side="top"
          focusable={false}
          render={
            <div
              dir={trimmedEmail ? 'ltr' : undefined}
              className="text-text-secondary ms-3 me-2 min-w-0 cursor-default truncate py-2 text-sm rtl:text-right"
              role="note"
            >
              {accountEmail}
            </div>
          }
        />
        <Menu.MenuSeparator className="bg-surface-hover -mx-1 my-1 h-px border-0" />
        <HelpSubmenu
          helpAndFaqURL={startupConfig?.helpAndFaqURL}
          termsOfServiceURL={termsOfServiceUrl}
          privacyPolicyURL={privacyPolicyUrl}
          onShowShortcuts={() => setShowShortcutsDialog(true)}
        />
        <Menu.MenuItem onClick={() => setShowArchived(true)} className="select-item text-sm">
          <SidebarIcon icon={Archive} className="icon-md" />
          {localize('com_nav_archived_chats')}
        </Menu.MenuItem>

        <Menu.MenuItem
          onClick={() => {
            /** The menu is gone by the time the dialog captures focus, so the
             *  account button has to be named here or focus returns to the
             *  document body when the dialog closes. */
            setFilesDialogTrigger(accountSettingsButtonRef);
            setShowFiles(true);
          }}
          className="select-item text-sm"
          data-testid="nav-files"
        >
          <Files className="icon-md" aria-hidden="true" />
          {localize('com_nav_my_files')}
        </Menu.MenuItem>
        {setsUpEvents && (
          <Menu.MenuItem
            onClick={() => navigate(ACTIVITY_PATH)}
            className="select-item text-sm"
            data-testid="nav-event-connections"
          >
            <Plug className="icon-md" aria-hidden="true" />
            {localize('com_nav_event_connections')}
          </Menu.MenuItem>
        )}
        {!setsUpEvents && loadingEvents && (
          <div
            aria-hidden="true"
            data-testid="nav-event-connections-loading"
            className="select-item pointer-events-none cursor-default text-sm"
          >
            <Skeleton className="icon-md shrink-0 rounded" />
            <Skeleton className="h-5 w-24 rounded" />
          </div>
        )}
        <Menu.MenuItem
          onClick={() => setShowSettings(true)}
          className="select-item text-sm"
          data-testid="nav-settings"
        >
          <GearIcon className="icon-md" aria-hidden="true" />
          {localize('com_nav_settings')}
        </Menu.MenuItem>
        <Menu.MenuSeparator className="bg-surface-hover -mx-1 my-1 h-px border-0" />
        <Menu.MenuItem onClick={() => logout()} className="select-item text-sm">
          <LogOut className="icon-md" aria-hidden="true" />
          {localize('com_nav_log_out')}
        </Menu.MenuItem>
      </Menu.Menu>
      {showArchived && (
        <ArchivedChatsModal
          open={showArchived}
          onOpenChange={setShowArchived}
          triggerRef={accountSettingsButtonRef}
        />
      )}
    </Menu.MenuProvider>
  );
}

export default memo(AccountSettings);

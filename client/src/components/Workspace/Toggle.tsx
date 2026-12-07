import { useAtom } from 'jotai';
import { Button, Sidebar, TooltipAnchor } from '@librechat/client';
import {
  sidebarLabelsAtom,
  resolveSidebarLabels,
  resolveConfiguredSidebarLabels,
} from '~/store/sidebarLabels';
import OpenSidebar, { CLOSE_SIDEBAR_ID } from '~/components/Chat/Menus/OpenSidebar';
import useDirection, { inlineSide } from '~/hooks/Nav/useDirection';
import SidebarIcon from '~/components/UnifiedSidebar/icons/Icon';
import useDrawerViewport from '~/hooks/Nav/useDrawerViewport';
import { useGetStartupConfig } from '~/data-provider';
import { useLocalize } from '~/hooks';

export default function WorkspaceToggle() {
  const localize = useLocalize();
  const mobile = useDrawerViewport();
  const tooltipSide = inlineSide(useDirection(), 'end');
  const { data: config, isSuccess } = useGetStartupConfig();
  const [preference, setPreference] = useAtom(sidebarLabelsAtom);
  if (mobile) {
    return <OpenSidebar testId="workspace-navigation-toggle" />;
  }
  const configuredLabels = resolveConfiguredSidebarLabels(
    config?.interface?.sidebarLabels,
    isSuccess || config != null,
  );
  if (typeof configuredLabels === 'boolean') {
    return null;
  }
  const labels = resolveSidebarLabels(preference);
  const label = localize(labels ? 'com_nav_close_sidebar' : 'com_nav_open_sidebar');
  return (
    <TooltipAnchor
      side={tooltipSide}
      description={label}
      enabled={!labels}
      render={
        <Button
          id={labels ? CLOSE_SIDEBAR_ID : undefined}
          data-testid={labels ? 'close-sidebar-button' : 'open-sidebar-button'}
          variant="nav"
          size={labels ? 'nav-row' : 'icon'}
          aria-label={label}
          aria-expanded={labels}
          className={labels ? 'w-full shrink-0' : 'h-9 w-9 shrink-0'}
          onClick={() => setPreference(labels ? 'icons' : 'labels')}
        >
          <SidebarIcon
            icon={Sidebar}
            animation={labels ? 'panel-left-close' : 'panel-left-open'}
            className="h-5 w-5 shrink-0 rtl:-scale-x-100"
          />
          <span data-sidebar-navigation-label="" aria-hidden={!labels}>
            {label}
          </span>
        </Button>
      }
    />
  );
}

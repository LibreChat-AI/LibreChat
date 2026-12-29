import { memo } from 'react';
import type { PointerEvent, RefObject } from 'react';
import type { NavLink } from '~/common';
import { isRtlElement } from '~/hooks/Nav/useDirection';
import SidePanelNav from '~/components/SidePanel/Nav';
import { UpdateLine } from '~/components/Update';
import ExpandedPanel from './ExpandedPanel';
import { useLocalize } from '~/hooks';

function Sidebar({
  links,
  expanded,
  width,
  minWidth,
  maxWidth,
  onCollapse,
  onExpand,
  onLeaveInsights,
  switchToHistory,
  showLabels = false,
  workspace = false,
  animateLayout = true,
  navRef,
  separatorRef,
  canResize = true,
  onResizeStart,
  onResizeKeyboard,
}: {
  links: NavLink[];
  expanded: boolean;
  width: number;
  minWidth: number;
  maxWidth: number;
  onCollapse: () => void;
  onExpand: () => void;
  onLeaveInsights: () => void;
  switchToHistory: boolean;
  showLabels?: boolean;
  workspace?: boolean;
  animateLayout?: boolean;
  navRef?: RefObject<HTMLElement>;
  separatorRef?: RefObject<HTMLDivElement>;
  canResize?: boolean;
  onResizeStart: (e: PointerEvent<HTMLElement>) => void;
  onResizeKeyboard: (direction: 'shrink' | 'grow' | 'reset') => void;
}) {
  const localize = useLocalize();
  return (
    <>
      <div className="flex h-full w-full overflow-hidden">
        <ExpandedPanel
          links={links}
          expanded={expanded}
          onCollapse={onCollapse}
          onExpand={onExpand}
          onLeaveInsights={onLeaveInsights}
          switchToHistory={switchToHistory}
          showLabels={showLabels}
          workspace={workspace}
          animateLayout={animateLayout}
        />
        {!workspace && (
          <nav
            ref={navRef}
            data-sidebar-panel-fade={expanded ? 'open' : 'closed'}
            data-sidebar-transition={animateLayout ? undefined : 'none'}
            className="border-border-light bg-surface-sidebar min-h-0 flex-1 overflow-hidden border-e opacity-100 data-[sidebar-panel-fade=closed]:pointer-events-none data-[sidebar-panel-fade=closed]:opacity-0"
            aria-hidden={!expanded}
            inert={!expanded ? '' : undefined}
          >
            <div data-sidebar-panel-content="" className="flex h-full flex-col">
              <div className="min-h-0 flex-1">
                <SidePanelNav links={links} expanded={expanded} />
              </div>
              <UpdateLine className="mx-2 mb-2" />
            </div>
          </nav>
        )}
      </div>
      {!workspace && canResize && (
        <div
          ref={separatorRef}
          role="separator"
          aria-orientation="vertical"
          aria-label={localize('com_nav_resize_sidebar')}
          aria-valuenow={Math.round(width)}
          aria-valuemin={Math.round(minWidth)}
          aria-valuemax={Math.round(maxWidth)}
          tabIndex={expanded ? 0 : -1}
          className="hover:bg-border-medium active:bg-border-heavy absolute inset-e-0 top-0 z-10 h-full w-1 cursor-col-resize touch-none transition-colors"
          onPointerDown={onResizeStart}
          onDoubleClick={() => expanded && onResizeKeyboard('reset')}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              if (!e.repeat) {
                if (expanded) {
                  onCollapse();
                } else {
                  onExpand();
                }
              }
              return;
            }
            if (!expanded) {
              return;
            }
            if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') {
              return;
            }
            /** The handle sits on the inline-end edge, so the arrow pointing away from the
             *  sidebar grows it: right in LTR, left in RTL. */
            const towardEnd = (e.key === 'ArrowRight') !== isRtlElement(e.currentTarget);
            onResizeKeyboard(towardEnd ? 'grow' : 'shrink');
          }}
        />
      )}
    </>
  );
}

export default memo(Sidebar);

import React, { useContext, useEffect, useLayoutEffect, useState } from 'react';
import * as Ariakit from '@ariakit/react';
import type * as t from '~/common';
import { useDialogHost, usePopoverZIndex } from './OriginalDialog';
import useHeldEscape from '~/hooks/useHeldEscape';
import useMenuEscape from '~/hooks/useMenuEscape';
import { cn, disabledInkClasses } from '~/utils';
import useRemScale from '~/hooks/useRemScale';
import './Dropdown.css';

export const dropdownItemSpacing = 'gap-2 px-3 py-3.5 md:px-2.5 md:py-2';
/** A row of a dropdown, for a menu that has to build its rows itself. */
export const dropdownRowClasses: string = `group text-text-primary hover:bg-surface-hover focus:bg-surface-hover flex w-full cursor-pointer items-center justify-start rounded-lg text-start text-sm font-normal outline-hidden ${dropdownItemSpacing}`;
export const dropdownPanelClasses = 'popover-ui pointer-events-auto';

interface DropdownProps {
  'data-icon-motion'?: 'off';
  'data-icon-motion-scope'?: string;
  children?: React.ReactNode;
  keyPrefix?: string;
  trigger: React.ReactNode;
  items: t.MenuItemProps[];
  isOpen: boolean;
  setIsOpen: (isOpen: boolean) => void;
  className?: string;
  iconClassName?: string;
  itemClassName?: string;
  sameWidth?: boolean;
  /** Preferred CSS minimum width, capped to the space available to the menu. */
  minWidth?: string;
  anchor?: { x: string; y: string };
  gutter?: number;
  /** The side of the trigger the menu opens on, and the edge it lines up with. */
  placement?: Ariakit.MenuStoreProps['placement'];
  modal?: boolean;
  portal?: boolean;
  portalElement?: Ariakit.MenuProps['portalElement'];
  preserveTabOrder?: boolean;
  focusLoop?: boolean;
  menuId: string;
  mountByState?: boolean;
  unmountOnHide?: boolean;
  finalFocus?: React.RefObject<HTMLElement>;
  autoFocusOnShow?: Ariakit.MenuProps['autoFocusOnShow'];
  getAnchorRect?: Ariakit.MenuProps['getAnchorRect'];
}

type MenuProps = Omit<
  DropdownProps,
  'trigger' | 'isOpen' | 'setIsOpen' | 'focusLoop' | 'mountByState' | 'placement'
> &
  Ariakit.MenuProps & {
    /** Closes the outermost menu, so a pick made inside a submenu does not leave its parent open. */
    hideAll?: () => void;
  };

const DropdownPopup: React.FC<DropdownProps> = ({
  trigger,
  isOpen,
  setIsOpen,
  focusLoop,
  mountByState,
  placement,
  autoFocusOnShow,
  ...props
}) => {
  const menu = Ariakit.useMenuStore({ open: isOpen, setOpen: setIsOpen, focusLoop, placement });
  /** A menu that mounts as it opens withdraws the focus its trigger asked for, so it is asked for
   *  again once the menu is there. */
  const takesFocus = autoFocusOnShow ?? mountByState;
  useEffect(() => {
    if (isOpen && takesFocus === true) {
      menu.setAutoFocusOnShow(true);
    }
  }, [isOpen, takesFocus, menu]);
  const hideAll = () => menu.hide();
  if (mountByState) {
    return (
      <Ariakit.MenuProvider store={menu}>
        {trigger}
        {isOpen && <Menu {...props} hideAll={hideAll} autoFocusOnShow={autoFocusOnShow} />}
      </Ariakit.MenuProvider>
    );
  }
  return (
    <Ariakit.MenuProvider store={menu}>
      {trigger}
      <Menu {...props} hideAll={hideAll} autoFocusOnShow={autoFocusOnShow} />
    </Ariakit.MenuProvider>
  );
};

/** A dialog's content scrolls or clips, which would cut a menu portaled into it to the dialog's box.
 *  Shown in the browser's top layer, the menu stays in the dialog for focus and screen readers and
 *  has the whole window for room. Without the Popover API it stays within the box. */
const useTopLayer = (menu: Ariakit.MenuStore | undefined, host: HTMLElement | null) => {
  const wrapper = Ariakit.useStoreState(menu, 'popoverElement');
  const mounted = Ariakit.useStoreState(menu, 'mounted');
  useLayoutEffect(() => {
    const dialog = host?.parentElement;
    if (!dialog || !mounted || !wrapper?.isConnected || typeof wrapper.showPopover !== 'function') {
      return;
    }
    const raise = () => {
      wrapper.setAttribute('popover', 'manual');
      wrapper.showPopover();
    };
    /* A row can open a dialog over this one and keep the menu open. Nothing outside the top
     * layer paints above it, so the menu comes down while focus is in that other dialog. */
    const follow = (event: FocusEvent) => {
      const inside = event.target instanceof Node && dialog.contains(event.target);
      if (inside === wrapper.hasAttribute('popover')) {
        return;
      }
      if (inside) {
        raise();
      } else {
        wrapper.removeAttribute('popover');
      }
      menu?.render();
    };
    raise();
    document.addEventListener('focusin', follow);
    return () => {
      document.removeEventListener('focusin', follow);
      wrapper.removeAttribute('popover');
    };
  }, [host, menu, mounted, wrapper]);
};

const hasSubmenu = (item: t.MenuItemProps): boolean =>
  (item.subItems?.length ?? 0) > 0 || (item.groupItems?.some(hasSubmenu) ?? false);

const Menu: React.FC<MenuProps> = ({
  'data-icon-motion': iconMotion,
  'data-icon-motion-scope': motionScope,
  items,
  children,
  menuId,
  keyPrefix,
  className,
  iconClassName,
  itemClassName,
  modal,
  portal,
  sameWidth,
  minWidth,
  gutter = 8,
  finalFocus,
  unmountOnHide,
  preserveTabOrder,
  hideAll,
  hideOnEscape,
  style,
  ...props
}) => {
  const menu = Ariakit.useMenuContext();
  const zIndex = usePopoverZIndex();
  /** A submenu portals into its parent menu's portal. An inline parent has none, so the submenu
   *  would land on `body`, outside a modal dialog's focus trap, which pulls focus back out of it.
   *  An inline parent hosts its submenus beside itself instead: in the same dialog, and outside
   *  its own scroll box, which would clip them. */
  const [host, setHost] = useState<HTMLDivElement | null>(null);
  const inherited = useContext(Ariakit.PortalContext);
  /** A portaled menu inside a dialog stays in it: on `body` the dialog's focus trap takes focus
   *  back, so the arrow keys never reach the rows. A target already in the dialog, such as a parent
   *  menu's portal, is kept. A modal menu there is only portaled, as the dialog is already modal and
   *  a second trap would take its role away. */
  const dialogHost = useDialogHost();
  const target =
    dialogHost != null && !dialogHost.parentElement?.contains(inherited) ? dialogHost : inherited;
  const inline = !(portal ?? modal ?? false);
  /** A caller that names its own portal element has placed the menu itself. */
  const raised = dialogHost != null && !inline && props.portalElement == null;
  useTopLayer(menu, raised ? dialogHost : null);
  const hostsSubmenus = inline && items.some(hasSubmenu);
  /** Inside an `OGDialog`, Escape closes the menu (and any menu it opened from), as Ariakit does
   *  everywhere else, and the dialog stays open for the next one. */
  useHeldEscape(menu, menu?.hideAll);
  const handleEscape = useMenuEscape(menu, hideOnEscape);
  /** An item with an id is keyed by it, so a focused row stays the same element when items are added
   *  before it. A missing or repeated id falls back to the position, which cannot collide. */
  const seenIds = new Set<string>();
  const itemKey = (item: t.MenuItemProps, index: number) => {
    if (item.id != null && !seenIds.has(item.id)) {
      seenIds.add(item.id);
      return `${keyPrefix ?? ''}${item.id}`;
    }
    return `${keyPrefix ?? ''}${index}-${item.id ?? ''}`;
  };
  function renderItem(item: t.MenuItemProps, index: number, parent: string): React.ReactNode {
    if (item.groupItems) {
      const visible = item.groupItems.filter((child) => child.show !== false);
      if (!visible.length) return null;
      return (
        <Ariakit.MenuGroup key={itemKey(item, index)}>
          <Ariakit.MenuGroupLabel className="text-text-secondary px-2 pt-1.5 pb-1 text-xs font-medium">
            {item.label}
          </Ariakit.MenuGroupLabel>
          {visible.map((child, childIndex) => renderItem(child, childIndex, `${parent}-${index}`))}
        </Ariakit.MenuGroup>
      );
    }
    const { subItems } = item;
    if (item.separate === true) {
      return <Ariakit.MenuSeparator key={index} className="border-border-medium my-1 h-px" />;
    }
    if (subItems && subItems.length > 0) {
      return (
        <SubMenuItem
          key={itemKey(item, index)}
          iconMotion={iconMotion}
          item={item}
          subItems={subItems}
          menuId={`${parent}-${index}`}
          hideAll={hideAll ?? (() => menu?.hide())}
          iconClassName={iconClassName}
          itemClassName={itemClassName}
        />
      );
    }

    return (
      <Ariakit.MenuItem
        key={itemKey(item, index)}
        id={item.id}
        className={cn(dropdownRowClasses, disabledInkClasses, itemClassName, item.className)}
        disabled={item.disabled}
        render={
          item.render ??
          (item.hideOnClick === false && item.ref != null ? <button type="button" /> : undefined)
        }
        ref={item.ref}
        hideOnClick={item.hideOnClick}
        aria-haspopup={item.ariaHasPopup}
        aria-controls={item.ariaControls}
        aria-label={item.ariaLabel}
        aria-checked={item.ariaChecked}
        {...(item.ariaChecked !== undefined ? { role: item.ariaRole ?? 'menuitemcheckbox' } : {})}
        onClick={(event) => {
          event.preventDefault();
          if (item.onClick) {
            item.onClick(event);
          }
          if (item.hideOnClick === false) {
            return;
          }
          if (hideAll) {
            hideAll();
            return;
          }
          menu?.hide();
        }}
      >
        {item.icon != null && (
          <span
            className={cn('size-theme-icon me-2 shrink-0 [&>svg]:size-full', iconClassName)}
            aria-hidden="true"
          >
            {item.icon}
          </span>
        )}
        {item.label}
        {item.kbd != null && (
          <kbd className="text-text-tertiary ms-auto hidden font-sans text-xs group-hover:inline group-focus:inline">
            ⌘{item.kbd}
          </kbd>
        )}
        {item.shortcut != null && (
          <kbd className="text-text-secondary ms-auto hidden ps-6 font-sans text-xs [@media(hover:hover)]:inline">
            <span dir="ltr">{item.shortcut}</span>
          </kbd>
        )}
      </Ariakit.MenuItem>
    );
  }
  const rows = items
    .filter((item) => item.show !== false)
    .map((item, index) => renderItem(item, index, menuId));
  const popup = (
    <Ariakit.Menu
      data-icon-motion-scope={motionScope}
      data-icon-motion={iconMotion}
      id={menuId}
      modal={dialogHost == null ? modal : false}
      gutter={gutter}
      portal={portal ?? modal}
      fixed={raised}
      wrapperProps={raised ? { className: 'popover-raised' } : undefined}
      sameWidth={sameWidth}
      finalFocus={finalFocus}
      unmountOnHide={unmountOnHide}
      preserveTabOrder={preserveTabOrder}
      hideOnEscape={handleEscape}
      style={{
        zIndex,
        minWidth:
          minWidth == null
            ? undefined
            : `min(${minWidth}, calc(100vw - 1rem), var(--popover-available-width, 100vw))`,
        ...style,
      }}
      /* Portaled menus land beside modal OGDialog layers, which set
         `pointer-events: none` on body and re-enable it only on their own
         content. Without `pointer-events-auto` the menu inherits `none` and its
         items become hit-transparent (danny-avila/LibreChat#14487). */
      className={cn(dropdownPanelClasses, className)}
      {...props}
    >
      {inline ? (
        <Ariakit.PortalContext.Provider value={host ?? inherited}>
          {rows}
        </Ariakit.PortalContext.Provider>
      ) : (
        rows
      )}
      {children}
    </Ariakit.Menu>
  );
  /** Positioned like the menu's own wrapper, so it adds no box to the trigger's row and shares the
   *  menu's containing block and clipping. The fragment stays put whether or not it renders, so a
   *  submenu appearing in the items does not remount the open menu. */
  return (
    <>
      <Ariakit.PortalContext.Provider value={target}>{popup}</Ariakit.PortalContext.Provider>
      {hostsSubmenus && <div ref={setHost} className="absolute" />}
    </>
  );
};

/** Owns its store: sharing one across siblings would open every submenu of a menu together. */
const SubMenuItem: React.FC<{
  iconMotion?: 'off';
  item: t.MenuItemProps;
  subItems: t.MenuItemProps[];
  menuId: string;
  hideAll: () => void;
  iconClassName?: string;
  itemClassName?: string;
}> = ({ item, subItems, menuId, hideAll, iconClassName, itemClassName, iconMotion }) => {
  const store = Ariakit.useMenuStore();
  /** Ariakit takes the gutter in pixels while the parent menu's padding is in rem: scaling it keeps
   *  the submenu clear of the parent menu at every UI scale. */
  const remScale = useRemScale();
  /** The parent's `hideAll` closes only its own store: a submenu that stays mounted would be left
   *  open in its portal, so this store is closed with it. */
  const hideSubmenuAndParents = () => {
    store.hide();
    hideAll();
  };
  return (
    <Ariakit.MenuProvider store={store}>
      {/* A submenu trigger is a MenuItem and a MenuButton in one element: as a bare
          MenuButton it is not part of the parent menu's arrow-key order. */}
      <Ariakit.MenuItem
        className={cn(
          'group text-text-primary hover:bg-surface-hover focus:bg-surface-hover flex w-full cursor-pointer items-center justify-between rounded-lg text-sm outline-hidden',
          dropdownItemSpacing,
          disabledInkClasses,
          itemClassName,
        )}
        disabled={item.disabled}
        id={item.id}
        ref={item.ref}
        render={<Ariakit.MenuButton render={item.render} />}
      >
        <span className="flex items-center gap-2">
          {item.icon != null && (
            <span
              className={cn('size-theme-icon me-2 shrink-0 [&>svg]:size-full', iconClassName)}
              aria-hidden="true"
            >
              {item.icon}
            </span>
          )}
          {item.label}
        </span>
        <Ariakit.MenuButtonArrow className="stroke-1 text-base opacity-75" />
      </Ariakit.MenuItem>
      <Menu
        data-icon-motion={iconMotion}
        items={subItems}
        menuId={menuId}
        gutter={(item.subMenuGutter ?? 14) * remScale}
        portal={true}
        hideAll={hideSubmenuAndParents}
        style={{ maxHeight: 'min(24rem, var(--popover-available-height, 24rem))' }}
      />
    </Ariakit.MenuProvider>
  );
};

export default DropdownPopup;

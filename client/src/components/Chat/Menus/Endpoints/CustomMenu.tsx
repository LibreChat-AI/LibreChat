import * as React from 'react';
import * as Ariakit from '@ariakit/react';
import { useMenuEscape, useRemScale } from '@librechat/client';
import useDirection, { inlineSide } from '~/hooks/Nav/useDirection';
import { cn } from '~/utils';

export interface CustomMenuProps extends Ariakit.MenuButtonProps<'div'> {
  label?: React.ReactNode;
  values?: Record<string, any>;
  onValuesChange?: (values: Record<string, any>) => void;
  searchValue?: string;
  onSearch?: (value: string) => void;
  combobox?: Ariakit.ComboboxProps['render'];
  comboboxLabel?: string;
  /** What the searchable list is. An option cannot expand, so a list with rows that open a
   *  submenu is a `tree`; Ariakit gives the rows and the search field the matching roles. */
  listRole?: 'listbox' | 'tree';
  trigger?: Ariakit.MenuButtonProps['render'];
  /** The trigger brings its whole look, so the root menu adds none of its own to it. */
  styledTrigger?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** Extra classes for the popover panel. Given on the root menu, it reaches the
   *  submenus opened from it too, so a host styles both panels with one opt-in. */
  popoverClassName?: string;
}

const PopoverClassContext = React.createContext<string | undefined>(undefined);

/** Distance in px at 1x UI scale between a parent menu panel and its submenu.
 *  Restores the 5px border-box gap from before #22255 and #22308 regardless of
 *  panel padding, scrollbar width, writing direction, or flip side. */
const SUBMENU_GUTTER = 5;

export const CustomMenu = React.forwardRef<HTMLDivElement, CustomMenuProps>(function CustomMenu(
  {
    label,
    children,
    values,
    onValuesChange,
    searchValue,
    onSearch,
    combobox,
    comboboxLabel,
    listRole = 'listbox',
    trigger,
    styledTrigger = false,
    defaultOpen,
    onOpenChange,
    popoverClassName,
    ...props
  },
  ref,
) {
  const listRef = React.useRef<HTMLDivElement | null>(null);
  const overflowCleanupRef = React.useRef<(() => void) | null>(null);
  const [hasOverflowed, setHasOverflowed] = React.useState(false);

  /** Reserve a single-sided scrollbar gutter only once a menu overflows during
   *  the current open session, keeping it latched until unmount so filtering a
   *  long list down to a short one never shifts rows sideways. */
  const setListRef = React.useCallback((node: HTMLDivElement | null) => {
    overflowCleanupRef.current?.();
    overflowCleanupRef.current = null;
    listRef.current = node;
    if (!node) {
      setHasOverflowed((prev) => (prev ? false : prev));
      return;
    }
    if (node.scrollHeight > node.clientHeight + 1) {
      setHasOverflowed(true);
      return;
    }
    let resizeObserver: ResizeObserver | null = null;
    let mutationObserver: MutationObserver | null = null;
    const disconnect = () => {
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
      resizeObserver = null;
      mutationObserver = null;
    };
    const check = () => {
      if (node.scrollHeight > node.clientHeight + 1) {
        disconnect();
        setHasOverflowed(true);
      }
    };
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(check);
      resizeObserver.observe(node);
    }
    if (typeof MutationObserver !== 'undefined') {
      mutationObserver = new MutationObserver(check);
      mutationObserver.observe(node, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['style'],
      });
    }
    overflowCleanupRef.current = disconnect;
  }, []);

  React.useEffect(
    () => () => {
      overflowCleanupRef.current?.();
      overflowCleanupRef.current = null;
    },
    [],
  );

  const parent = Ariakit.useMenuContext();
  const remScale = useRemScale();
  const inheritedPopoverClass = React.useContext(PopoverClassContext);
  const popoverClass = popoverClassName ?? inheritedPopoverClass;
  const searchable = searchValue != null || !!onSearch || !!combobox;
  /** Submenus open toward the inline end, away from the sidebar, in either direction;
   *  Ariakit also derives the open/close arrow keys from this physical side. The root menu
   *  opens under its button on the start edge, which `start` already mirrors right to left. */
  const direction = useDirection();

  const menuStore = Ariakit.useMenuStore({
    showTimeout: 100,
    placement: parent ? inlineSide(direction, 'end') : 'bottom-start',
    defaultOpen: defaultOpen,
    setOpen: onOpenChange,
  });
  const isOpen = menuStore.useState('open');
  const handleEscape = useMenuEscape(menuStore);
  const rootMenuStateClass = isOpen
    ? 'bg-surface-active-alt hover:bg-surface-active-alt'
    : 'bg-presentation hover:bg-surface-active-alt';
  /** Nested triggers sit on the popover, whose bg-presentation resolves to the
   *  same value as surface-secondary in dark and within 3/255 of it in light,
   *  so highlighting with it leaves keyboard focus invisible. */
  const nestedMenuStateClass = isOpen
    ? 'bg-surface-hover'
    : 'hover:bg-surface-hover data-[active-item]:bg-surface-hover';

  /** A key typed in a submenu's search field is forwarded to the highlighted row, which
   *  belongs to the field's list and not to the menu, so Ariakit does not close the submenu
   *  on it. Before the caret reaches the start of the field, the arrow still moves it. */
  const closeKey = inlineSide(direction, 'start') === 'left' ? 'ArrowLeft' : 'ArrowRight';
  const handleCloseKey = (event: React.KeyboardEvent<HTMLInputElement>) => {
    const { selectionStart, selectionEnd } = event.currentTarget;
    if (!parent || event.key !== closeKey || selectionStart !== 0 || selectionEnd !== 0) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    menuStore.hide();
  };

  /** Anchor submenus horizontally to the parent menu's positioning box rather than
   *  the row so scrollbar gutters, panel padding, and enter-scale transforms do not
   *  shift the gap, while keeping the row's vertical alignment. */
  const getAnchorRect = React.useCallback(
    (anchor: HTMLElement | null) => {
      if (!anchor) {
        return null;
      }
      const row = anchor.getBoundingClientRect();
      const panel = parent?.getState().popoverElement ?? parent?.getState().contentElement;
      if (!panel?.isConnected) {
        return row;
      }
      const bounds = panel.getBoundingClientRect();
      if (bounds.width <= 0) {
        return row;
      }
      return {
        x: bounds.left,
        y: row.top,
        width: bounds.width,
        height: row.height,
      };
    },
    [parent],
  );

  const element = (
    <Ariakit.MenuProvider store={menuStore} values={values} setValues={onValuesChange}>
      <Ariakit.MenuButton
        ref={ref}
        {...props}
        className={cn(
          !parent &&
            !styledTrigger &&
            'border-border-light text-text-primary rounded-theme-control flex h-9 w-full items-center justify-center gap-2 border px-3 py-2 text-sm',
          parent && nestedMenuStateClass,
          !parent && !styledTrigger && rootMenuStateClass,
          props.className,
        )}
        render={parent ? <CustomMenuItem render={trigger} /> : trigger}
      >
        <span className="flex-1">{label}</span>
        <Ariakit.MenuButtonArrow className="stroke-1 text-base opacity-75" />
      </Ariakit.MenuButton>
      <Ariakit.Menu
        ref={searchable ? undefined : setListRef}
        hideOnEscape={handleEscape}
        portal
        overlap
        unmountOnHide
        gutter={parent ? SUBMENU_GUTTER * remScale : 4}
        getAnchorRect={parent ? getAnchorRect : undefined}
        className={cn(
          parent ? 'animate-popover-left' : 'animate-popover',
          'z-40 flex max-h-[min(28.125rem,var(--popover-available-height))] w-full outline-hidden!',
          'border-border-menu rounded-theme-menu-panel w-[var(--menu-width,auto)] min-w-[min(18.75rem,90vw)] flex-col border',
          'bg-surface-menu text-text-primary text-sm shadow-lg',
          'max-w-[calc(100vw-4rem)] sm:max-h-[calc(65vh)] sm:max-w-[25rem]',
          searchable
            ? 'overflow-clip p-0'
            : cn('overflow-y-auto p-1', hasOverflowed && '[scrollbar-gutter:stable]'),
          popoverClass,
        )}
      >
        <PopoverClassContext.Provider value={popoverClass}>
          <SearchableContext.Provider value={searchable}>
            {searchable ? (
              <>
                <ClearSearch onSearch={onSearch} />
                <div
                  className={cn(
                    'shrink-0 overflow-hidden p-1',
                    hasOverflowed && '[scrollbar-gutter:stable]',
                  )}
                >
                  <Ariakit.Combobox
                    autoSelect
                    /** Mounting a new window while dragging the scrollbar must not select
                     * its first item and scroll the menu back to the start of that group. */
                    getAutoSelectId={() => (listRef.current?.scrollTop ? null : undefined)}
                    onChangeCapture={() => {
                      if (listRef.current) {
                        listRef.current.scrollTop = 0;
                      }
                    }}
                    render={combobox}
                    aria-label={comboboxLabel}
                    placeholder={comboboxLabel}
                    onKeyDownCapture={handleCloseKey}
                    className={cn(
                      'placeholder:text-text-secondary flex h-10 w-full items-center justify-center rounded-lg border-none bg-transparent px-2 text-base',
                      'sm:h-8 sm:text-sm',
                      'focus-visible:ring-focus-control focus:ring-0 focus:outline-hidden focus-visible:ring-2',
                    )}
                  />
                </div>
                <Ariakit.ComboboxList
                  ref={setListRef}
                  role={listRole}
                  className={cn(
                    'relative min-h-0 overflow-y-auto p-1 pt-0',
                    hasOverflowed && '[scrollbar-gutter:stable]',
                  )}
                >
                  {children}
                </Ariakit.ComboboxList>
              </>
            ) : (
              children
            )}
          </SearchableContext.Provider>
        </PopoverClassContext.Provider>
      </Ariakit.Menu>
    </Ariakit.MenuProvider>
  );

  if (searchable) {
    return (
      <Ariakit.ComboboxProvider
        resetValueOnHide
        defaultOpen={defaultOpen}
        includesBaseElement={false}
        value={searchValue}
        setValue={onSearch}
      >
        {element}
      </Ariakit.ComboboxProvider>
    );
  }

  return element;
});

/** Drops the typed search once its popup is gone. `resetValueOnHide` alone misses Escape and
 *  the arrow back to the parent row when the popup animates: the search store stays open. */
function ClearSearch({ onSearch }: Pick<CustomMenuProps, 'onSearch'>) {
  const combobox = Ariakit.useComboboxContext();
  const latest = React.useRef(onSearch);
  latest.current = onSearch;
  React.useEffect(
    () => () => {
      combobox?.resetValue();
      latest.current?.('');
    },
    [combobox],
  );
  return null;
}

export const CustomMenuSeparator = React.forwardRef<HTMLHRElement, Ariakit.MenuSeparatorProps>(
  function CustomMenuSeparator(props, ref) {
    return (
      <Ariakit.MenuSeparator
        ref={ref}
        {...props}
        className={cn('border-border-light my-0.5 h-0 w-full border-t', props.className)}
      />
    );
  },
);

const SearchableContext = React.createContext(false);

export interface CustomMenuItemProps extends Omit<Ariakit.ComboboxItemProps, 'store'> {
  name?: string;
}

export const CustomMenuItem = React.forwardRef<HTMLDivElement, CustomMenuItemProps>(
  function CustomMenuItem({ name, value, ...props }, ref) {
    const menu = Ariakit.useMenuContext();
    const searchable = React.useContext(SearchableContext);
    const defaultProps: CustomMenuItemProps = {
      ref,
      focusOnHover: true,
      blurOnHoverEnd: false,
      ...props,
      className: cn(
        /** Keyboard focus uses the hover surface: the menu sits on
         *  bg-presentation, which resolves to the same value as
         *  surface-secondary in dark and within 3/255 of it in light, so an
         *  active item styled that way cannot render against its own popover. */
        'relative flex w-full min-w-0 cursor-default scroll-m-1 scroll-mt-[var(--label-height,0.25rem)] items-center gap-2 rounded-lg px-2 py-1 outline-hidden! hover:bg-surface-hover aria-disabled:opacity-25 aria-selected:bg-surface-hover data-[active-item]:bg-surface-hover data-[active-item]:text-text-primary sm:text-sm before:absolute before:bottom-1 before:inset-s-0 before:top-1 before:w-0.5 before:rounded-full before:bg-transparent data-[active-item]:before:bg-text-primary',
        props.className,
      ),
    };

    const checkable = Ariakit.useStoreState(menu, (state) => {
      if (!name) {
        return false;
      }
      if (value == null) {
        return false;
      }
      return state?.values[name] != null;
    });

    const checked = Ariakit.useStoreState(menu, (state) => {
      if (!name) {
        return false;
      }
      return state?.values[name] === value;
    });

    // If the item is checkable, we render a checkmark icon next to the label.
    if (checkable) {
      defaultProps.children = (
        <React.Fragment>
          <span className="flex-1">{defaultProps.children}</span>
          <Ariakit.MenuItemCheck checked={checked} />
          {searchable && (
            // When an item is displayed in a search menu as a role=option
            // element instead of a role=menuitemradio, we can't depend on the
            // aria-checked attribute. Although NVDA and JAWS announce it
            // accurately, VoiceOver doesn't. TalkBack does announce the checked
            // state, but misleadingly implies that a double tap will change the
            // state, which isn't the case. Therefore, we use a visually hidden
            // element to indicate whether the item is checked or not, ensuring
            // cross-browser/AT compatibility.
            <Ariakit.VisuallyHidden>{checked ? 'checked' : 'not checked'}</Ariakit.VisuallyHidden>
          )}
        </React.Fragment>
      );
    }

    // If the item is not rendered in a search menu (listbox), we can render it
    // as a MenuItem/MenuItemRadio.
    if (!searchable) {
      if (name != null && value != null) {
        const radioProps = { ...defaultProps, name, value, hideOnClick: true };
        return <Ariakit.MenuItemRadio {...radioProps} />;
      }
      return <Ariakit.MenuItem {...defaultProps} />;
    }

    return (
      <Ariakit.ComboboxItem
        {...defaultProps}
        setValueOnClick={false}
        value={checkable ? value : undefined}
        selectValueOnClick={() => {
          if (name == null || value == null) {
            return false;
          }
          // By default, clicking on a ComboboxItem will update the
          // selectedValue state of the combobox. However, since we're sharing
          // state between combobox and menu, we also need to update the menu's
          // values state.
          menu?.setValue(name, value);
          return true;
        }}
        hideOnClick={(event) => {
          // Make sure that clicking on a combobox item that opens a nested
          // menu/dialog does not close the menu.
          const expandable = event.currentTarget.hasAttribute('aria-expanded');
          if (expandable) {
            return false;
          }
          // By default, clicking on a ComboboxItem only closes its own popover.
          // However, since we're in a menu context, we also close all parent
          // menus.
          menu?.hideAll();
          return true;
        }}
      />
    );
  },
);

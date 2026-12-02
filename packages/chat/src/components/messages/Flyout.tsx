import React from 'react';
import * as Ariakit from '@ariakit/react';
import {
  Button,
  cn,
  useRemScale,
  useMediaQuery,
  usePopoverZIndex,
  dropdownItemSpacing,
} from '@librechat/client';
import type { ReactNode, Ref } from 'react';

type FlyoutProps = {
  label: string;
  icon: ReactNode;
  children: ReactNode;
  /** Receives the row, for a caller that returns focus to it. */
  triggerRef?: Ref<HTMLButtonElement>;
  /** Extra classes for the side panel, which takes its width from its content. */
  className?: string;
};

/** The surface of a menu panel, drawn like the parent menu's: its theme surface, border and radius. */
const panelClasses = [
  'pointer-events-auto flex max-h-[min(24rem,var(--popover-available-height,24rem))] max-w-[calc(100vw-1rem)] flex-col overflow-auto overscroll-contain',
  'rounded-theme-popover border border-border-menu bg-surface-popover p-2 text-text-primary shadow-lg outline-hidden',
  'origin-top scale-95 opacity-0 transition duration-theme-normal ease-out motion-reduce:transition-none',
  'data-[enter]:scale-100 data-[enter]:opacity-100',
].join(' ');

/**
 * A menu row that opens its content in a panel beside the menu. The row is a `MenuItem` and a
 * `MenuButton` in one element, so it stays in the parent's arrow-key order: ArrowRight opens the
 * panel, and ArrowLeft or Escape closes it and returns focus to the row.
 */
export default function Flyout({
  label,
  icon,
  children,
  className,
  triggerRef,
}: FlyoutProps): React.JSX.Element {
  /** Ariakit takes the gutter in pixels while the parent menu's padding is in rem. */
  const scale = useRemScale();
  /** Beside a menu there is no room for a panel on a phone: it opens under its row instead. */
  const narrow = useMediaQuery('(max-width: 767px)');
  const zIndex = usePopoverZIndex();
  const classes = cn(panelClasses, className);
  const store = Ariakit.useMenuStore({ placement: narrow ? 'bottom-end' : 'right-start' });
  return (
    <Ariakit.MenuProvider store={store}>
      <Ariakit.MenuItem
        className={cn('h-auto w-full justify-between text-start', dropdownItemSpacing)}
        render={<Ariakit.MenuButton render={<Button ref={triggerRef} variant="ghost" />} />}
      >
        <span className="flex items-center gap-2">
          {icon}
          {label}
        </span>
        <Ariakit.MenuButtonArrow className="stroke-1 text-base opacity-75" />
      </Ariakit.MenuItem>
      <Ariakit.Menu
        portal
        unmountOnHide
        gutter={(narrow ? 4 : 11) * scale}
        aria-label={label}
        style={{ zIndex }}
        className={classes}
      >
        {children}
      </Ariakit.Menu>
    </Ariakit.MenuProvider>
  );
}

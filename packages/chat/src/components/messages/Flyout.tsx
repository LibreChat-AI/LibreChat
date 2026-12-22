import React from 'react';
import * as Ariakit from '@ariakit/react';
import {
  cn,
  Button,
  useRemScale,
  useMediaQuery,
  useLocalize,
  usePopoverZIndex,
  dropdownItemSpacing,
  dropdownPanelClasses,
} from '@librechat/client';
import type { ReactNode, Ref } from 'react';

export type FlyoutProps = {
  label: string;
  icon: ReactNode;
  children: ReactNode;
  /** Receives the row, for a caller that returns focus to it. */
  triggerRef?: Ref<HTMLButtonElement>;
  /** Extra classes for the side panel, which takes its width from its content. */
  className?: string;
  testId?: string;
  /** The row holds the current choice, such as a reply's saved rating: announced as selected. */
  selected?: boolean;
};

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
  testId,
  selected = false,
}: FlyoutProps): React.JSX.Element {
  const localize = useLocalize();
  /** Ariakit takes the gutter in pixels while the parent menu's padding is in rem. */
  const scale = useRemScale();
  /** Beside a menu there is no room for a panel on a phone: it opens under its row instead. */
  const narrow = useMediaQuery('(max-width: 767px)');
  const zIndex = usePopoverZIndex();
  const classes = cn(dropdownPanelClasses, className);
  const store = Ariakit.useMenuStore({ placement: narrow ? 'bottom-end' : 'right-start' });
  return (
    <Ariakit.MenuProvider store={store}>
      <Ariakit.MenuItem
        data-testid={testId}
        className={cn(
          'text-text-primary focus:bg-surface-hover h-auto w-full justify-between text-start',
          dropdownItemSpacing,
        )}
        render={<Ariakit.MenuButton render={<Button ref={triggerRef} variant="ghost" />} />}
      >
        <span className="flex items-center gap-2">
          {icon}
          {label}
          {selected && (
            <Ariakit.VisuallyHidden>{` ${localize('com_a11y_selected')}`}</Ariakit.VisuallyHidden>
          )}
        </span>
        <Ariakit.MenuButtonArrow className="stroke-1 text-base opacity-75" />
      </Ariakit.MenuItem>
      <Ariakit.Menu
        portal
        unmountOnHide
        hideOnEscape={() => {
          /** Keep the selected rating available for another choice after dismissing its panel. */
          if (!selected) return true;
          store.hide();
          return false;
        }}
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

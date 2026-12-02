import { forwardRef } from 'react';
import * as Ariakit from '@ariakit/react';
import { Button, cn, dropdownItemSpacing } from '@librechat/client';
import type {
  MouseEventHandler,
  ComponentPropsWithoutRef,
  ForwardRefExoticComponent,
  RefAttributes,
} from 'react';

type Props = Omit<ComponentPropsWithoutRef<typeof Button>, 'onClick'> & {
  /** Typed for any element: a destructive menu row is a plain menu item, not a button. */
  onClick?: MouseEventHandler<HTMLElement>;
  /** A menu row in the destructive ink, the way a menu's other destructive items are drawn. */
  destructive?: boolean;
};

/** The same disclosure can open its existing popover from a standalone button or a menu row. */
const ActionButton: ForwardRefExoticComponent<Props & RefAttributes<HTMLButtonElement>> =
  forwardRef<HTMLButtonElement, Props>(function ActionButton(
    { children, className, destructive, ...props },
    ref,
  ) {
    const menu = Ariakit.useMenuContext();
    if (!menu) {
      return (
        <Button {...props} className={className} ref={ref}>
          {children}
        </Button>
      );
    }
    if (destructive) {
      return (
        <Ariakit.MenuItem
          aria-label={props['aria-label']}
          aria-description={props['aria-description']}
          aria-disabled={props['aria-disabled']}
          onClick={props.onClick}
          store={menu}
          hideOnClick={false}
          className={cn(
            'group font-theme-control text-text-destructive hover:bg-surface-hover focus:bg-surface-hover flex w-full cursor-pointer items-center rounded-lg text-start text-sm outline-hidden',
            dropdownItemSpacing,
            className,
          )}
        >
          {children}
          {props['aria-label']}
        </Ariakit.MenuItem>
      );
    }
    return (
      <Ariakit.MenuItem
        role={props['aria-pressed'] === undefined ? 'menuitem' : 'menuitemcheckbox'}
        aria-checked={props['aria-pressed']}
        store={menu}
        hideOnClick={false}
        render={<Button ref={ref} {...props} aria-pressed={undefined} variant="ghost" />}
        className={cn(
          'text-text-primary focus:bg-surface-hover h-auto w-full justify-start text-start',
          dropdownItemSpacing,
          className,
        )}
      >
        {children}
        {props['aria-label']}
      </Ariakit.MenuItem>
    );
  });

export default ActionButton;

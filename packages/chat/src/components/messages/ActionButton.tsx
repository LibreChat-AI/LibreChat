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
  /** Typed for any element: a plain menu row is a menu item, not a button. */
  onClick?: MouseEventHandler<HTMLElement>;
  /** A menu row drawn as a plain item rather than a button, in the menu's primary ink, such as
   *  Delete message, whose confirmation carries the destructive color instead. */
  plain?: boolean;
};

/** The same disclosure can open its existing popover from a standalone button or a menu row. */
const ActionButton: ForwardRefExoticComponent<Props & RefAttributes<HTMLButtonElement>> =
  forwardRef<HTMLButtonElement, Props>(function ActionButton(
    { children, className, plain, ...props },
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
    if (plain) {
      return (
        <Ariakit.MenuItem
          aria-label={props['aria-label']}
          aria-description={props['aria-description']}
          aria-disabled={props['aria-disabled']}
          onClick={props.onClick}
          store={menu}
          hideOnClick={false}
          className={cn(
            'group font-theme-control text-text-primary hover:bg-surface-hover focus:bg-surface-hover flex w-full cursor-pointer items-center rounded-lg text-start text-sm outline-hidden',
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

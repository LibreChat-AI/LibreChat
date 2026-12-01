import { forwardRef } from 'react';
import * as Ariakit from '@ariakit/react';
import { Button, cn, dropdownItemSpacing } from '@librechat/client';
import type { ComponentPropsWithoutRef, ForwardRefExoticComponent, RefAttributes } from 'react';

type Props = ComponentPropsWithoutRef<typeof Button>;

/** The same disclosure can open its existing popover from a standalone button or a menu row. */
const ActionButton: ForwardRefExoticComponent<Props & RefAttributes<HTMLButtonElement>> =
  forwardRef<HTMLButtonElement, Props>(function ActionButton(
    { children, className, ...props },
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
    return (
      <Ariakit.MenuItem
        role={props['aria-pressed'] === undefined ? 'menuitem' : 'menuitemcheckbox'}
        aria-checked={props['aria-pressed']}
        store={menu}
        hideOnClick={false}
        render={
          <Button
            ref={ref}
            {...props}
            aria-pressed={undefined}
            variant={props.variant === 'destructive-soft' ? 'destructive-soft' : 'ghost'}
          />
        }
        className={cn('h-auto w-full justify-start text-start', dropdownItemSpacing, className)}
      >
        {children}
        {props['aria-label']}
      </Ariakit.MenuItem>
    );
  });

export default ActionButton;

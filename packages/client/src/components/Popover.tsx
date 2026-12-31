import * as React from 'react';
import * as PopoverPrimitive from '@radix-ui/react-popover';
import { usePortalContainer } from '../Providers/PortalContext';
import { cn } from '~/utils';

/**
 * Radix popover parts, so a consumer of this library (the chat package among them) composes an
 * anchored, focus-managed popup without its own dependency on Radix. The root, trigger, portal
 * and close parts are Radix's own; `PopoverContent` adds the panel's surface, edge, radius,
 * shadow and enter/exit motion, and callers add only size and layout through `className`.
 */
const Popover: React.FC<PopoverPrimitive.PopoverProps> = PopoverPrimitive.Root;

const PopoverAnchor: React.ForwardRefExoticComponent<
  PopoverPrimitive.PopoverAnchorProps & React.RefAttributes<HTMLDivElement>
> = PopoverPrimitive.Anchor;

const PopoverTrigger: React.ForwardRefExoticComponent<
  PopoverPrimitive.PopoverTriggerProps & React.RefAttributes<HTMLButtonElement>
> = PopoverPrimitive.Trigger;

/** Radix's portal, into the element a `PortalProvider` names where the caller names none. */
const PopoverPortal: React.FC<PopoverPrimitive.PopoverPortalProps> = ({ container, ...props }) => {
  const fallback = usePortalContainer();
  return <PopoverPrimitive.Portal container={container ?? fallback} {...props} />;
};

const PopoverContent: React.ForwardRefExoticComponent<
  PopoverPrimitive.PopoverContentProps & React.RefAttributes<HTMLDivElement>
> = React.forwardRef<
  React.ElementRef<typeof PopoverPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof PopoverPrimitive.Content>
>(({ className, ...props }, ref) => (
  <PopoverPrimitive.Content
    ref={ref}
    className={cn(
      'border-border-light bg-surface-secondary text-text-primary motion-safe:data-[state=open]:animate-in motion-safe:data-[state=closed]:animate-out motion-safe:data-[state=closed]:fade-out-0 motion-safe:data-[state=open]:fade-in-0 motion-safe:data-[state=closed]:zoom-out-95 motion-safe:data-[state=open]:zoom-in-95 rounded-theme-popover z-50 origin-(--radix-popover-content-transform-origin) border shadow-xl [animation-duration:150ms] [animation-timing-function:cubic-bezier(0.23,1,0.32,1)] data-[state=closed]:[animation-duration:100ms] motion-reduce:animate-none [[data-input-modality=keyboard]_&]:data-[state=closed]:animate-none [[data-input-modality=keyboard]_&]:data-[state=open]:animate-none',
      className,
    )}
    {...props}
  />
));
PopoverContent.displayName = 'PopoverContent';

const PopoverClose: React.ForwardRefExoticComponent<
  PopoverPrimitive.PopoverCloseProps & React.RefAttributes<HTMLButtonElement>
> = PopoverPrimitive.Close;

export { Popover, PopoverAnchor, PopoverTrigger, PopoverPortal, PopoverContent, PopoverClose };

import * as React from 'react';
import * as HoverCardPrimitive from '@radix-ui/react-hover-card';
import { usePortalContainer } from '../Providers/PortalContext';
import { useNestedPopoverStyle } from './OriginalDialog';
import { cn } from '~/utils';

const HoverCard: React.FC<HoverCardPrimitive.HoverCardProps> = HoverCardPrimitive.Root;

const HoverCardTrigger: React.ForwardRefExoticComponent<
  HoverCardPrimitive.HoverCardTriggerProps & React.RefAttributes<HTMLAnchorElement>
> = HoverCardPrimitive.Trigger;

/** Radix's portal, into the element a `PortalProvider` names where the caller names none. */
const HoverCardPortal: React.FC<HoverCardPrimitive.HoverCardPortalProps> = ({
  container,
  ...props
}) => {
  const fallback = usePortalContainer();
  return <HoverCardPrimitive.Portal container={container ?? fallback} {...props} />;
};

const HoverCardContent: React.ForwardRefExoticComponent<
  Omit<HoverCardPrimitive.HoverCardContentProps & React.RefAttributes<HTMLDivElement>, 'ref'> & {
    disabled?: boolean;
    /** `flush` drops the panel padding so a footer or divider can run edge to edge. */
    size?: 'default' | 'flush';
  } & React.RefAttributes<HTMLDivElement>
> = React.forwardRef<
  React.ElementRef<typeof HoverCardPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof HoverCardPrimitive.Content> & {
    disabled?: boolean;
    size?: 'default' | 'flush';
  }
>(
  (
    {
      className = '',
      align = 'center',
      sideOffset = 6,
      disabled = false,
      size = 'default',
      style,
      ...props
    },
    ref,
  ) => {
    const nestedStyle = useNestedPopoverStyle();
    if (disabled) {
      return null;
    }

    return (
      <HoverCardPrimitive.Content
        ref={ref}
        align={align}
        sideOffset={sideOffset}
        style={{ ...nestedStyle, ...style }}
        className={cn(
          'bg-surface-secondary text-text-primary data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 rounded-theme-menu-panel z-50 w-64 max-w-[min(calc(100vw-1rem),var(--radix-hover-card-content-available-width))] origin-(--radix-hover-card-content-transform-origin) border shadow-md outline-hidden duration-150 ease-out motion-reduce:data-[state=closed]:animate-none motion-reduce:data-[state=open]:animate-none',
          size === 'flush' ? 'p-0' : 'p-4',
          // Over a dialog the card sits on a surface of its own tone, so its edge needs more weight.
          nestedStyle ? 'border-border-medium' : 'border-border-light',
          className,
        )}
        {...props}
      />
    );
  },
);
HoverCardContent.displayName = HoverCardPrimitive.Content.displayName;

export { HoverCard, HoverCardTrigger, HoverCardContent, HoverCardPortal };

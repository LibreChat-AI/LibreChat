import * as React from 'react';
import { JSX } from 'react/jsx-runtime';
import * as AlertDialogPrimitive from '@radix-ui/react-alert-dialog';
import {
  DIALOG_SURFACE_CLASSES,
  DIALOG_OVERLAY_CLASSES,
  dialogZIndex,
  useDialogDepth,
  useDialogLevel,
  useDialogEscape,
  DialogLayer,
} from './OriginalDialog';
import { usePortalContainer } from '../Providers/PortalContext';
import { cn, disabledFillClasses } from '~/utils';
import { useExitOnUnmount } from './exit';

const AlertDialog: React.FC<AlertDialogPrimitive.AlertDialogProps> = AlertDialogPrimitive.Root;

const AlertDialogTrigger: React.ForwardRefExoticComponent<
  AlertDialogPrimitive.AlertDialogTriggerProps & React.RefAttributes<HTMLButtonElement>
> = AlertDialogPrimitive.Trigger;

/**
 * Renders overlay and content directly into Radix's portal without an intermediate wrapper
 * so `DialogPortal`'s `Presence` observes each child's exit animation before unmounting.
 */
const AlertDialogPortal: React.FC<AlertDialogPrimitive.AlertDialogPortalProps> = ({
  container,
  ...props
}) => {
  const fallback = usePortalContainer();
  return <AlertDialogPrimitive.Portal container={container ?? fallback} {...props} />;
};
AlertDialogPortal.displayName = AlertDialogPrimitive.Portal.displayName;

const AlertDialogOverlay = React.forwardRef<
  React.ElementRef<typeof AlertDialogPrimitive.Overlay>,
  React.ComponentPropsWithoutRef<typeof AlertDialogPrimitive.Overlay> & { level: number }
>(({ className = '', style, level, ...props }, ref) => {
  const zIndex = level > 0 ? dialogZIndex(level).overlay : 50;

  return (
    <AlertDialogPrimitive.Overlay
      className={cn(DIALOG_OVERLAY_CLASSES, className)}
      style={{ ...style, zIndex }}
      {...props}
      ref={ref}
    />
  );
});
AlertDialogOverlay.displayName = AlertDialogPrimitive.Overlay.displayName;

const AlertDialogContent: React.ForwardRefExoticComponent<
  Omit<AlertDialogPrimitive.AlertDialogContentProps & React.RefAttributes<HTMLDivElement>, 'ref'> &
    React.RefAttributes<HTMLDivElement>
> = React.forwardRef<
  React.ElementRef<typeof AlertDialogPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof AlertDialogPrimitive.Content>
>(({ className = '', style, children, onEscapeKeyDown: propsOnEscapeKeyDown, ...props }, ref) => {
  const depth = useDialogDepth();
  const { level, attach } = useDialogLevel(depth > 0 ? depth + 1 : 0);
  const zIndex = level > 0 ? dialogZIndex(level).content : 50;
  const overlayRef = React.useRef<HTMLDivElement | null>(null);
  /** Uses a hidden `AlertDialogPrimitive.Action` (which is a scoped `DialogPrimitive.Close`
   *  that does not overwrite Radix's `cancelRef` auto-focus target) so Escape routes cleanly
   *  for controlled and uncontrolled alert dialogs alike. */
  const escapeFallbackRef = React.useRef<HTMLButtonElement>(null);
  const { contentRef, composedRef, handleEscapeKeyDown } = useDialogEscape({
    onNode: attach,
    ref,
    onEscapeKeyDown: propsOnEscapeKeyDown,
    onClose: () => escapeFallbackRef.current?.click(),
  });
  useExitOnUnmount(overlayRef, contentRef);

  return (
    <AlertDialogPortal>
      <AlertDialogOverlay ref={overlayRef} level={level} />
      <AlertDialogPrimitive.Content
        ref={composedRef}
        onEscapeKeyDown={handleEscapeKeyDown}
        className={cn('text-text-primary fixed', DIALOG_SURFACE_CLASSES, 'max-w-lg', className)}
        style={{ ...style, zIndex }}
        {...props}
      >
        <DialogLayer level={level}>{children}</DialogLayer>
        <AlertDialogPrimitive.Action
          ref={escapeFallbackRef}
          className="sr-only"
          tabIndex={-1}
          aria-hidden="true"
        />
      </AlertDialogPrimitive.Content>
    </AlertDialogPortal>
  );
});
AlertDialogContent.displayName = AlertDialogPrimitive.Content.displayName;

const AlertDialogHeader: {
  ({ className, ...props }: React.HTMLAttributes<HTMLDivElement>): JSX.Element;
  displayName: string;
} = ({ className = '', ...props }: React.HTMLAttributes<HTMLDivElement>): JSX.Element => (
  <div className={cn('flex min-w-0 flex-col space-y-2 text-start', className)} {...props} />
);
AlertDialogHeader.displayName = 'AlertDialogHeader';

const AlertDialogFooter: {
  ({ className, ...props }: React.HTMLAttributes<HTMLDivElement>): JSX.Element;
  displayName: string;
} = ({ className = '', ...props }: React.HTMLAttributes<HTMLDivElement>): JSX.Element => (
  <div className={cn('flex min-w-0 flex-wrap justify-end gap-2', className)} {...props} />
);
AlertDialogFooter.displayName = 'AlertDialogFooter';

const AlertDialogTitle: React.ForwardRefExoticComponent<
  Omit<
    AlertDialogPrimitive.AlertDialogTitleProps & React.RefAttributes<HTMLHeadingElement>,
    'ref'
  > &
    React.RefAttributes<HTMLHeadingElement>
> = React.forwardRef<
  React.ElementRef<typeof AlertDialogPrimitive.Title>,
  React.ComponentPropsWithoutRef<typeof AlertDialogPrimitive.Title>
>(({ className = '', ...props }, ref) => (
  <AlertDialogPrimitive.Title
    ref={ref}
    className={cn(
      'text-text-primary font-display min-w-0 text-lg font-semibold break-words',
      className,
    )}
    {...props}
  />
));
AlertDialogTitle.displayName = AlertDialogPrimitive.Title.displayName;

const AlertDialogDescription: React.ForwardRefExoticComponent<
  Omit<
    AlertDialogPrimitive.AlertDialogDescriptionProps & React.RefAttributes<HTMLParagraphElement>,
    'ref'
  > &
    React.RefAttributes<HTMLParagraphElement>
> = React.forwardRef<
  React.ElementRef<typeof AlertDialogPrimitive.Description>,
  React.ComponentPropsWithoutRef<typeof AlertDialogPrimitive.Description>
>(({ className = '', ...props }, ref) => (
  <AlertDialogPrimitive.Description
    ref={ref}
    className={cn('text-text-secondary min-w-0 text-sm break-words', className)}
    {...props}
  />
));
AlertDialogDescription.displayName = AlertDialogPrimitive.Description.displayName;

const AlertDialogAction: React.ForwardRefExoticComponent<
  Omit<
    AlertDialogPrimitive.AlertDialogActionProps & React.RefAttributes<HTMLButtonElement>,
    'ref'
  > &
    React.RefAttributes<HTMLButtonElement>
> = React.forwardRef<
  React.ElementRef<typeof AlertDialogPrimitive.Action>,
  React.ComponentPropsWithoutRef<typeof AlertDialogPrimitive.Action>
>(({ className = '', asChild, ...props }, ref) => (
  <AlertDialogPrimitive.Action
    ref={ref}
    asChild={asChild}
    className={cn(
      /** An `asChild` button owns its fill: these would merge after its variant and replace it. */
      !asChild && 'bg-surface-inverted text-text-inverted hover:bg-surface-inverted-hover',
      'focus-visible:ring-focus-control h-theme-button inline-flex items-center justify-center rounded-md px-4 py-2 text-sm font-semibold transition-colors focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:outline-hidden disabled:cursor-not-allowed disabled:opacity-50 motion-reduce:transition-none',
      disabledFillClasses,
      className,
    )}
    {...props}
  />
));
AlertDialogAction.displayName = AlertDialogPrimitive.Action.displayName;

const AlertDialogCancel: React.ForwardRefExoticComponent<
  Omit<
    AlertDialogPrimitive.AlertDialogCancelProps & React.RefAttributes<HTMLButtonElement>,
    'ref'
  > &
    React.RefAttributes<HTMLButtonElement>
> = React.forwardRef<
  React.ElementRef<typeof AlertDialogPrimitive.Cancel>,
  React.ComponentPropsWithoutRef<typeof AlertDialogPrimitive.Cancel>
>(({ className = '', ...props }, ref) => (
  <AlertDialogPrimitive.Cancel
    ref={ref}
    className={cn(
      'border-border-light text-text-primary hover:bg-surface-hover focus-visible:ring-focus-control h-theme-button inline-flex items-center justify-center rounded-md border bg-transparent px-4 py-2 text-sm font-semibold transition-colors focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:outline-hidden disabled:cursor-not-allowed disabled:opacity-50 motion-reduce:transition-none',
      disabledFillClasses,
      className,
    )}
    {...props}
  />
));
AlertDialogCancel.displayName = AlertDialogPrimitive.Cancel.displayName;

export {
  AlertDialog,
  AlertDialogTrigger,
  AlertDialogContent,
  AlertDialogHeader,
  AlertDialogFooter,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogAction,
  AlertDialogCancel,
};

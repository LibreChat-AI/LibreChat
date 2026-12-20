import * as React from 'react';
import { JSX } from 'react/jsx-runtime';
import * as AlertDialogPrimitive from '@radix-ui/react-alert-dialog';
import {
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
      className={cn(
        'bg-scrim-alert motion-safe:data-[state=closed]:fade-out-0 motion-safe:data-[state=open]:fade-in-0 motion-safe:data-[state=open]:animate-in motion-safe:data-[state=closed]:animate-out fixed inset-0 z-50 data-[state=closed]:pointer-events-none! motion-safe:ease-[cubic-bezier(0.23,1,0.32,1)] motion-safe:data-[state=closed]:duration-150 motion-safe:data-[state=open]:duration-200 motion-reduce:animate-none',
        className,
      )}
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
        className={cn(
          /** The dialog surface is otherwise borderless: in high contrast it sits on
           *  a canvas of its own colour, so it needs a drawn edge. Positioning uses
           *  standalone `translate` so enter/exit `transform` keyframes compose without
           *  replacing the mobile bottom-sheet or desktop centered placement. */
          'bg-surface-dialog high-contrast:border high-contrast:border-solid high-contrast:border-border-medium motion-safe:data-[state=closed]:fade-out-0 motion-safe:data-[state=open]:fade-in-0 motion-safe:data-[state=closed]:zoom-out-95 motion-safe:data-[state=open]:zoom-in-95 motion-safe:data-[state=closed]:slide-out-to-bottom-[2%] motion-safe:data-[state=open]:slide-in-from-bottom-[2%] motion-safe:data-[state=open]:animate-in motion-safe:data-[state=closed]:animate-out fixed bottom-0 left-[50%] z-50 grid w-full max-w-lg translate-x-[-50%] gap-4 rounded-t-2xl p-6 data-[state=closed]:pointer-events-none! motion-safe:ease-[cubic-bezier(0.23,1,0.32,1)] motion-safe:data-[state=closed]:duration-150 motion-safe:data-[state=open]:duration-200 motion-reduce:animate-none max-sm:pb-[calc(--spacing(6)+env(safe-area-inset-bottom,0px))] sm:top-[50%] sm:bottom-auto sm:translate-y-[-50%] sm:rounded-lg md:w-full',
          className,
        )}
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
  <div className={cn('flex flex-col space-y-2 text-start', className)} {...props} />
);
AlertDialogHeader.displayName = 'AlertDialogHeader';

const AlertDialogFooter: {
  ({ className, ...props }: React.HTMLAttributes<HTMLDivElement>): JSX.Element;
  displayName: string;
} = ({ className = '', ...props }: React.HTMLAttributes<HTMLDivElement>): JSX.Element => (
  <div className={cn('flex flex-wrap justify-end gap-2', className)} {...props} />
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
    className={cn('text-text-primary font-display text-lg font-semibold', className)}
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
    className={cn('text-text-secondary text-sm', className)}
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
>(({ className = '', ...props }, ref) => (
  <AlertDialogPrimitive.Action
    ref={ref}
    className={cn(
      'bg-surface-inverted text-text-inverted hover:bg-surface-inverted-hover focus:ring-focus-control inline-flex h-10 items-center justify-center rounded-md px-4 py-2 text-sm font-semibold transition-colors focus:ring-2 focus:ring-offset-2 focus:outline-hidden disabled:cursor-not-allowed disabled:opacity-50 motion-reduce:transition-none',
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
      'border-border-light text-text-primary hover:bg-surface-hover focus:ring-focus-control mt-2 inline-flex h-10 items-center justify-center rounded-md border bg-transparent px-4 py-2 text-sm font-semibold transition-colors focus:ring-2 focus:ring-offset-2 focus:outline-hidden disabled:cursor-not-allowed disabled:opacity-50 motion-reduce:transition-none sm:mt-0',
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
